export const GUEST_HELPERS = `
const __TREE_LINE_RE = /^(\\d+)\\s+(\\S+)(.*)$/;
const __DISABLED_RE = /\\[disabled\\]|\\bdisabled=true\\b/i;
function __parseTree(snapOrText) {
  const id = snapOrText && typeof snapOrText === "object" && typeof snapOrText.id === "string"
    ? snapOrText.id
    : undefined;
  const text = typeof snapOrText === "string"
    ? snapOrText
    : (snapOrText && typeof snapOrText === "object" ? (snapOrText.treeText ?? snapOrText.treeDiff ?? "") : "");
  if (!text) return [];
  const out = [];
  for (const raw of String(text).replace(/\\r\\n?/g, "\\n").split("\\n")) {
    if (!raw) continue;
    let body = raw;
    if (body.startsWith("+ ") || body.startsWith("~ ")) body = body.slice(2);
    let depth = 0;
    while (depth < body.length && body[depth] === "\\t") depth += 1;
    const match = __TREE_LINE_RE.exec(body.slice(depth));
    if (!match) continue;
    const index = Number.parseInt(match[1], 10);
    out.push({
      index,
      token: id ? id + ":" + index : String(index),
      role: match[2],
      raw: body,
      disabled: __DISABLED_RE.test(body),
    });
  }
  return out;
}
function __matches(el, q) {
  if (typeof q === "string") return el.raw.toLowerCase().includes(q.toLowerCase());
  if (!q || typeof q !== "object") return false;
  if (q.role && el.role.toLowerCase() !== String(q.role).toLowerCase()) return false;
  if (q.text && !el.raw.toLowerCase().includes(String(q.text).toLowerCase())) return false;
  if (q.enabled === true && el.disabled) return false;
  if (q.enabled === false && !el.disabled) return false;
  return true;
}
c.findAll = (snapOrText, q) => __parseTree(snapOrText).filter((el) => __matches(el, q));
c.find = (snapOrText, q) => __parseTree(snapOrText).find((el) => __matches(el, q)) ?? null;
`;

export const COMPUTER_SCRIPT_WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
const { newQuickJSWASMModuleFromVariant } = require(workerData.corePath);
const releaseSyncVariant = require(workerData.variantPath);

newQuickJSWASMModuleFromVariant(releaseSyncVariant.default || releaseSyncVariant).then((QuickJS) => {
  const rt = QuickJS.newRuntime();
  rt.setMemoryLimit(workerData.memoryLimit);
  rt.setMaxStackSize(workerData.maxStackBytes);
  let deadline = Date.now() + workerData.timeoutMs;
  let interrupted = false;
  rt.setInterruptHandler(() => {
    if (Date.now() > deadline) {
      interrupted = true;
      return true;
    }
    return false;
  });

  const vm = rt.newContext();
  const jsonGlobal = vm.getProp(vm.global, "JSON");
  const jsonParse = vm.getProp(jsonGlobal, "parse");
  const jsonStringify = vm.getProp(jsonGlobal, "stringify");
  const promiseCtor = vm.getProp(vm.global, "Promise");
  const promiseProto = vm.getProp(promiseCtor, "prototype");
  const nativePromiseThen = vm.getProp(promiseProto, "then");
  promiseProto.dispose();
  promiseCtor.dispose();

  const pending = new Map();
  const outboundQueue = [];
  let donePosted = false;
  let nextCallId = 1;
  let opCount = 0;
  let sleepCount = 0;
  let logCount = 0;
  let logBytes = 0;

  function capStr(val, maxChars) {
    const str = String(val);
    return str.length > maxChars ? str.slice(0, maxChars) + "...(truncated)" : str;
  }

  function postFail(error) {
    if (donePosted) return;
    donePosted = true;
    outboundQueue.length = 0;
    parentPort.postMessage({ kind: "done", ok: false, interrupted, error });
  }

  function flushOutbound() {
    if (donePosted || outboundQueue.length === 0) return;
    const batch = outboundQueue.splice(0, outboundQueue.length);
    for (const item of batch) parentPort.postMessage(item);
  }

  function toGuest(val) {
    const strHandle = vm.newString(JSON.stringify(val === undefined ? null : val));
    try {
      return vm.unwrapResult(vm.callFunction(jsonParse, jsonGlobal, strHandle));
    } finally {
      strHandle.dispose();
    }
  }

  function stringifyGuest(handle, maxBytes) {
    if (interrupted) return { ok: false, interrupted: true };
    const t = vm.typeof(handle);
    if (t === "undefined") return { ok: true, json: "null" };
    const res = vm.callFunction(jsonStringify, jsonGlobal, handle);
    if (res.error) {
      res.error.dispose();
      if (interrupted) return { ok: false, interrupted: true };
      return { ok: false, unserializable: true };
    }
    try {
      if (interrupted) return { ok: false, interrupted: true };
      if (vm.typeof(res.value) !== "string") return { ok: true, json: "null" };
      const json = vm.getString(res.value);
      const byteLen = Buffer.byteLength(json, "utf8");
      if (byteLen > maxBytes) return { ok: false, tooLarge: byteLen };
      return { ok: true, json };
    } finally {
      res.value.dispose();
    }
  }

  function readGuestStrProp(objHandle, prop, maxChars) {
    const val = vm.getProp(objHandle, prop);
    try {
      if (interrupted || vm.typeof(val) !== "string") return undefined;
      return capStr(vm.getString(val), maxChars);
    } finally {
      val.dispose();
    }
  }

  function safeDumpError(errHandle) {
    if (interrupted) return { message: "Script interrupted" };
    const savedDeadline = deadline;
    const savedInterrupted = interrupted;
    deadline = Date.now() + 80;
    try {
      const t = vm.typeof(errHandle);
      if (t === "string") return { message: capStr(vm.getString(errHandle), workerData.maxErrorMessageChars) };
      if (t === "object") {
        const out = {};
        const name = readGuestStrProp(errHandle, "name", 128);
        const code = readGuestStrProp(errHandle, "code", 64);
        const message = readGuestStrProp(errHandle, "message", workerData.maxErrorMessageChars);
        const hint = readGuestStrProp(errHandle, "hint", workerData.maxErrorHintChars);
        if (name) out.name = name;
        if (code) out.code = code;
        if (message !== undefined) out.message = message;
        if (hint) out.hint = hint;
        if (!interrupted) {
          const detailsHandle = vm.getProp(errHandle, "details");
          try {
            if (vm.typeof(detailsHandle) === "object") {
              const ser = stringifyGuest(detailsHandle, workerData.maxErrorDetailsBytes);
              if (ser.ok && ser.json !== "null") out.details = JSON.parse(ser.json);
            }
          } finally {
            detailsHandle.dispose();
          }
        }
        if (interrupted) {
          interrupted = savedInterrupted;
          return { message: out.message || "Script error inspection timed out." };
        }
        if (out.message === undefined) {
          const ser = stringifyGuest(errHandle, workerData.maxErrorMessageChars);
          out.message = ser.ok ? capStr(ser.json, workerData.maxErrorMessageChars) : "Script threw an error object.";
        }
        return out;
      }
      const ser = stringifyGuest(errHandle, workerData.maxErrorMessageChars);
      return { message: ser.ok ? capStr(ser.json, workerData.maxErrorMessageChars) : "Script threw an error." };
    } catch {
      return { message: "Script threw an unserializable error." };
    } finally {
      deadline = savedDeadline;
      if (!savedInterrupted) interrupted = false;
    }
  }

  function rejectWithCode(deferred, code, message) {
    const outHandle = deferred.handle.dup();
    const errObj = vm.newError(message);
    const codeHandle = vm.newString(code);
    vm.setProp(errObj, "code", codeHandle);
    codeHandle.dispose();
    deferred.reject(errObj);
    errObj.dispose();
    deferred.dispose();
    return outHandle;
  }

  function drainJobs() {
    while (!donePosted) {
      const res = vm.runtime.executePendingJobs();
      if (res.error) {
        const dumped = safeDumpError(res.error);
        res.error.dispose();
        postFail(dumped);
        return;
      }
      if (res.value === 0) break;
    }
    flushOutbound();
  }

  parentPort.on("message", (msg) => {
    try {
      if (donePosted || !msg || msg.kind !== "res") return;
      const entry = pending.get(msg.callId);
      if (!entry) return;
      pending.delete(msg.callId);
      if (msg.ok) {
        const valHandle = toGuest(msg.value);
        entry.resolve(valHandle);
        valHandle.dispose();
      } else {
        const errObj = vm.newError(String(msg.error?.message || "Computer operation failed"));
        for (const key of ["code", "hint"]) {
          if (msg.error?.[key]) {
            const strHandle = vm.newString(String(msg.error[key]));
            vm.setProp(errObj, key, strHandle);
            strHandle.dispose();
          }
        }
        if (msg.error?.details) {
          const detailsHandle = toGuest(msg.error.details);
          vm.setProp(errObj, "details", detailsHandle);
          detailsHandle.dispose();
        }
        entry.reject(errObj);
        errObj.dispose();
      }
      entry.dispose();
      drainJobs();
    } catch (err) {
      postFail({ message: capStr(err?.message || String(err), workerData.maxErrorMessageChars) });
    }
  });

  const cObj = vm.newObject();
  const bindHost = (name, kind) => {
    const fn = vm.newFunction(name, (argHandle) => {
      const deferred = vm.newPromise();
      if (kind === "sleep") {
        if (sleepCount >= workerData.maxSleeps) {
          return rejectWithCode(
            deferred,
            "action_timeout",
            "Computer script exceeded max " + workerData.maxSleeps + " sleep() calls per run.",
          );
        }
        if (!argHandle || vm.typeof(argHandle) !== "number" || !Number.isFinite(vm.getNumber(argHandle))) {
          return rejectWithCode(deferred, "invalid_argument", "c.sleep() expects a finite millisecond number.");
        }
        sleepCount += 1;
        const callId = nextCallId++;
        pending.set(callId, deferred);
        outboundQueue.push({ kind, callId, ms: vm.getNumber(argHandle) });
        return deferred.handle;
      }
      if (opCount >= workerData.maxOps) {
        return rejectWithCode(
          deferred,
          "action_timeout",
          "Computer script exceeded max " + workerData.maxOps + " operations per run.",
        );
      }
      opCount += 1;
      let arg;
      if (argHandle && vm.typeof(argHandle) !== "undefined") {
        const ser = stringifyGuest(argHandle, workerData.maxArgBytes);
        if (!ser.ok) {
          if (ser.interrupted) return rejectWithCode(deferred, "action_timeout", "c." + name + "() interrupted.");
          if (ser.tooLarge) {
            return rejectWithCode(
              deferred,
              "invalid_argument",
              "c." + name + "() argument exceeds " + workerData.maxArgBytes + " byte limit.",
            );
          }
          return rejectWithCode(deferred, "invalid_argument", "c." + name + "() argument must be JSON-serializable.");
        }
        arg = JSON.parse(ser.json);
      }
      const callId = nextCallId++;
      pending.set(callId, deferred);
      outboundQueue.push({ kind, callId, method: name, arg });
      return deferred.handle;
    });
    vm.setProp(cObj, name, fn);
    fn.dispose();
  };
  for (const method of workerData.methods) bindHost(method, "call");
  bindHost("sleep", "sleep");
  vm.setProp(vm.global, "c", cObj);
  cObj.dispose();

  const consoleObj = vm.newObject();
  const logFn = vm.newFunction("log", (...args) => {
    if (logCount >= workerData.maxLogs || logBytes >= workerData.maxLogBytes) return;
    const remain = workerData.maxLogBytes - logBytes;
    const parts = [];
    for (const argHandle of args) {
      if (vm.typeof(argHandle) === "string") {
        parts.push(capStr(vm.getString(argHandle), remain));
      } else {
        const ser = stringifyGuest(argHandle, remain);
        parts.push(ser.ok ? ser.json : "[unserializable]");
      }
    }
    const line = parts.join(" ");
    const byteLen = Buffer.byteLength(line, "utf8");
    if (logBytes + byteLen > workerData.maxLogBytes) return;
    logCount += 1;
    logBytes += byteLen;
    parentPort.postMessage({ kind: "log", line });
  });
  for (const lvl of ["log", "info", "warn", "error"]) vm.setProp(consoleObj, lvl, logFn);
  vm.setProp(vm.global, "console", consoleObj);
  logFn.dispose();
  consoleObj.dispose();

  vm.unwrapResult(vm.evalCode(workerData.guestHelpers, "helpers.js")).dispose();

  const evalRes = vm.evalCode("(async () => {\\n" + workerData.code + "\\n})()", "script.js");
  if (evalRes.error) {
    const dumped = safeDumpError(evalRes.error);
    evalRes.error.dispose();
    postFail(dumped);
    return;
  }
  const promiseHandle = evalRes.value;
  const onOk = vm.newFunction("onOk", (resultHandle) => {
    if (donePosted) return;
    if (interrupted) {
      postFail({ code: "action_timeout", message: "Computer script interrupted." });
      return;
    }
    if (pending.size > 0) {
      postFail({
        code: "invalid_argument",
        message:
          "Computer script returned with " + pending.size
          + " in-flight c.* call(s); await every c.* call before returning.",
      });
      return;
    }
    const ser = stringifyGuest(resultHandle, workerData.maxResultBytes);
    if (!ser.ok) {
      if (ser.interrupted) {
        postFail({ code: "action_timeout", message: "Computer script timed out while serializing return value." });
        return;
      }
      if (ser.tooLarge) {
        postFail({
          code: "invalid_argument",
          message:
            "Computer script return value (" + ser.tooLarge + " bytes) exceeds "
            + workerData.maxResultBytes + " byte limit.",
          hint: "Return only the concise fields/tokens you need instead of full raw trees or large buffers.",
        });
        return;
      }
      postFail({
        code: "invalid_argument",
        message: "Script return value must be JSON-serializable within sandbox memory limits.",
      });
      return;
    }
    donePosted = true;
    outboundQueue.length = 0;
    parentPort.postMessage({ kind: "done", ok: true, value: JSON.parse(ser.json) });
  });
  const onErr = vm.newFunction("onErr", (errHandle) => {
    postFail(safeDumpError(errHandle));
  });
  const thenRes = vm.callFunction(nativePromiseThen, promiseHandle, onOk, onErr);
  onOk.dispose();
  onErr.dispose();
  promiseHandle.dispose();
  if (thenRes.error) {
    const dumped = safeDumpError(thenRes.error);
    thenRes.error.dispose();
    postFail(dumped);
    return;
  }
  thenRes.value.dispose();
  drainJobs();
}).catch((err) => {
  const rawMsg = String(err?.message || err);
  const maxChars = workerData.maxErrorMessageChars || 4096;
  const msg = rawMsg.length > maxChars ? rawMsg.slice(0, maxChars) + "...(truncated)" : rawMsg;
  parentPort.postMessage({ kind: "done", ok: false, error: { message: msg } });
});
`;
