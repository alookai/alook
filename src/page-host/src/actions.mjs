const DISALLOWED_SERVER_ACTIONS = new Set(["upload", "snapshot", "asking", "context"]);
const DISALLOWED_DOCS_ACTIONS = new Set(["duplicate", "import"]);

function omitSchemaProperties(schema, keys) {
  if (!schema || typeof schema !== "object") return schema;
  const properties = schema.properties && typeof schema.properties === "object"
    ? Object.fromEntries(Object.entries(schema.properties).filter(([key]) => !keys.includes(key)))
    : schema.properties;
  const required = Array.isArray(schema.required)
    ? schema.required.filter((key) => !keys.includes(key))
    : schema.required;
  return {
    ...schema,
    ...(properties !== undefined ? { properties } : {}),
    ...(required !== undefined ? { required } : {}),
  };
}

function sanitizeDocsExport(action) {
  const base = omitSchemaProperties(action.schema, ["out"]);
  const formatProp = base?.properties?.format;
  const nextFormat = formatProp && typeof formatProp === "object" && Array.isArray(formatProp.enum)
    ? { ...formatProp, enum: formatProp.enum.filter((value) => value !== "pdf") }
    : formatProp;
  return {
    ...action,
    title: "The doc as markdown, Word or HTML: {format?, tab?, paper?}",
    schema: {
      ...base,
      ...(base?.properties ? { properties: { ...base.properties, ...(nextFormat ? { format: nextFormat } : {}) } } : {}),
    },
  };
}

function sanitizeSheetsAction(action) {
  if (action.name === "read") {
    return {
      ...action,
      title: "A read of the workbook: readSheets (the default), readCells, readCellFormats, readConditionalFormats, readCharts, readInteractive",
    };
  }
  if (action.name === "export") {
    return {
      ...action,
      title: "The Sheet as an Excel (or CSV) file",
      schema: omitSchemaProperties(action.schema, ["file"]),
    };
  }
  if (action.name === "widget") {
    return {
      ...action,
      schema: omitSchemaProperties(action.schema, ["codeFile"]),
    };
  }
  return action;
}

export function filterAlookActions(type, actions) {
  if (!Array.isArray(actions) || type === "page") return actions;
  const result = [];
  for (const action of actions) {
    if (!action || typeof action.name !== "string") continue;
    if (DISALLOWED_SERVER_ACTIONS.has(action.name)) continue;
    if (type === "docs") {
      if (DISALLOWED_DOCS_ACTIONS.has(action.name)) continue;
      result.push(action.name === "export" ? sanitizeDocsExport(action) : action);
      continue;
    }
    if (type === "sheets") {
      result.push(sanitizeSheetsAction(action));
      continue;
    }
    result.push(action);
  }
  return result;
}

export function validateAlookActionCall(type, name, args) {
  if (type === "page") return null;
  if (DISALLOWED_SERVER_ACTIONS.has(name)) return `Action "${name}" is not supported on Alook Page`;
  if (type === "docs") {
    if (DISALLOWED_DOCS_ACTIONS.has(name)) return `Action "${name}" is not supported on Alook Page`;
    if (name === "export" && args && typeof args === "object") {
      if (args.format === "pdf") return 'Export format "pdf" is not supported on Alook Page';
      if (args.out !== undefined) return 'Export argument "out" is not supported on Alook Page';
    }
  }
  if (type === "sheets" && args && typeof args === "object") {
    if (name === "read" && args.payload && typeof args.payload === "object" && args.payload.kind === "showGuide") return 'Read kind "showGuide" is not supported on Alook Page';
    if (name === "export" && args.file !== undefined) return 'Export argument "file" is not supported on Alook Page';
    if (name === "widget" && args.codeFile !== undefined) return 'Widget argument "codeFile" is not supported on Alook Page';
  }
  return null;
}
