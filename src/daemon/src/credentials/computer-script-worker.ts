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
  const promiseCtor = vm.getProp(vm.global, "Promise");
  const promiseProto = vm.getProp(promiseCtor, "prototype");
  const nativePromiseThen = vm.getProp(promiseProto, "then");
  promiseProto.dispose();
  promiseCtor.dispose();

  const pending = new Map();
  let nextCallId = 1;
  let opCount = 0;
  let sleepCount = 0;
  let logCount = 0;
  let logBytes = 0;

  function postFail(error) {
    parentPort.postMessage({ kind: "done", ok: false, interrupted, error });
  }

  function toGuest(val) {
    const strHandle = vm.newString(JSON.stringify(val === undefined ? null : val));
    try {
      return vm.unwrapResult(vm.callFunction(jsonParse, jsonGlobal, strHandle));
    } finally {
      strHandle.dispose();
    }
  }

  function safeDumpError(errHandle) {
    if (interrupted) return { message: "Script interrupted" };
    const savedDeadline = deadline;
    deadline = Infinity;
    try {
      const raw = vm.dump(errHandle);
      if (raw && typeof raw === "object") {
        const out = {};
        for (const key of ["name", "code", "message", "hint", "details"]) {
          if (raw[key] !== undefined) out[key] = raw[key];
        }
        if (out.details !== undefined) {
          const detailsJson = JSON.stringify(out.details);
          if (!detailsJson || Buffer.byteLength(detailsJson, "utf8") > workerData.maxErrorDetailsBytes) {
            delete out.details;
          }
        }
        return JSON.parse(JSON.stringify(out));
      }
      return { message: String(raw) };
    } catch {
      return { message: "Script threw an unserializable error." };
    } finally {
      deadline = savedDeadline;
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
    while (true) {
      const res = vm.runtime.executePendingJobs();
      if (res.error) {
        const dumped = safeDumpError(res.error);
        res.error.dispose();
        postFail(dumped);
        return;
      }
      if (res.value === 0) return;
    }
  }

  parentPort.on("message", (msg) => {
    try {
      if (!msg || msg.kind !== "res") return;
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
      postFail({ message: err?.message || String(err) });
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
        sleepCount += 1;
      } else {
        if (opCount >= workerData.maxOps) {
          return rejectWithCode(
            deferred,
            "action_timeout",
            "Computer script exceeded max " + workerData.maxOps + " operations per run.",
          );
        }
        opCount += 1;
      }
      let arg;
      if (argHandle) {
        try {
          arg = vm.dump(argHandle);
          const argJson = JSON.stringify(arg);
          if (argJson && Buffer.byteLength(argJson, "utf8") > workerData.maxArgBytes) {
            return rejectWithCode(
              deferred,
              "invalid_argument",
              "c." + name + "() argument exceeds " + workerData.maxArgBytes + " byte limit.",
            );
          }
        } catch {
          return rejectWithCode(
            deferred,
            "invalid_argument",
            "c." + name + "() argument must be JSON-serializable.",
          );
        }
      }
      const callId = nextCallId++;
      pending.set(callId, deferred);
      parentPort.postMessage(
        kind === "sleep" ? { kind, callId, ms: arg } : { kind, callId, method: name, arg },
      );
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
    const parts = [];
    for (const argHandle of args) {
      try {
        const dumped = vm.dump(argHandle);
        parts.push(typeof dumped === "string" ? dumped : JSON.stringify(dumped));
      } catch {
        parts.push("[unserializable]");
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
    try {
      const dumped = vm.dump(resultHandle);
      const encoded = JSON.stringify(dumped === undefined ? null : dumped);
      const byteLen = Buffer.byteLength(encoded ?? "null", "utf8");
      if (byteLen > workerData.maxResultBytes) {
        postFail({
          code: "invalid_argument",
          message:
            "Computer script return value (" + byteLen + " bytes) exceeds "
            + workerData.maxResultBytes + " byte limit.",
          hint: "Return only the concise fields/tokens you need instead of full raw trees or large buffers.",
        });
        return;
      }
      parentPort.postMessage({ kind: "done", ok: true, value: JSON.parse(encoded ?? "null") });
    } catch (err) {
      postFail({
        code: "invalid_argument",
        message: "Script return value must be JSON-serializable: " + (err?.message || String(err)),
      });
    }
  });
  const onErr = vm.newFunction("onErr", (errHandle) => {
    postFail(safeDumpError(errHandle));
  });
  vm.unwrapResult(vm.callFunction(nativePromiseThen, promiseHandle, onOk, onErr)).dispose();
  onOk.dispose();
  onErr.dispose();
  promiseHandle.dispose();
  drainJobs();
}).catch((err) => {
  parentPort.postMessage({ kind: "done", ok: false, error: { message: err?.message || String(err) } });
});
`;
