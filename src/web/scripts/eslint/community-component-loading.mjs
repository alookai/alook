import { dirname, relative, resolve, sep } from "node:path"

const src = resolve(import.meta.dirname, "../../src")
const factory = "@/lib/preloadable-lazy"
const warmups = new Map([
  ["components/community/channels/sidebar/sortable-channel.tsx", "../../shell/community-me-routes-bundle"],
  ["components/community/shell/rail/server-rail.tsx", "../community-me-routes-bundle"],
])

function variable(source, id) {
  for (let scope = source.getScope(id); scope; scope = scope.upper) {
    const binding = scope.set.get(id.name)
    if (binding) return binding
  }
}

function imported(source, id, seen = new Set()) {
  if (id.type !== "Identifier" || seen.has(id)) return
  seen.add(id)
  const def = variable(source, id)?.defs[0]
  if (def?.type === "ImportBinding") {
    return [def.parent.source.value, def.node.imported?.name ?? "default"]
  }
  if (def?.type === "Variable" && def.node.id.type === "Identifier" && def.node.init) {
    return imported(source, def.node.init, seen)
  }
}

function isFactoryArgument(source, node, name) {
  if (!node) return false
  const call = node.parent
  if (call.type !== "CallExpression" || call.arguments[0] !== node) return false
  const [from, method] = imported(source, call.callee) ?? []
  return from === factory && method === name
}

function enclosingLoader(node) {
  for (let p = node.parent; p; p = p.parent) {
    if (p.type === "ArrowFunctionExpression" || p.type === "FunctionExpression" || p.type === "FunctionDeclaration") return p
  }
}

function approved(source, node) {
  const owner = enclosingLoader(node)
  if (!owner) return false
  if (isFactoryArgument(source, owner, "createPreloadableLazy")) return true
  const declaration = owner.type === "FunctionDeclaration" ? owner : owner.parent
  if (!declaration.id || declaration.parent.type === "ExportNamedDeclaration" ||
      declaration.parent.parent?.type === "ExportNamedDeclaration") return false
  const reads = source.getDeclaredVariables(declaration)[0]?.references.filter(ref => ref.isRead())
  return reads?.length > 0 && reads.every(({ identifier }) => {
    if (isFactoryArgument(source, identifier, "createPreloadableLazy")) return true
    const loader = enclosingLoader(identifier)
    return identifier.parent.type === "CallExpression" && identifier.parent.callee === identifier &&
      loader && isFactoryArgument(source, loader, "createPreloadableLazy")
  })
}

function isWarmup(file, node) {
  const member = node.parent
  const call = member.parent
  return warmups.has(file) && node.source.value === warmups.get(file) &&
    member.type === "MemberExpression" && member.property.name === "catch" &&
    call.type === "CallExpression" && call.parent.operator === "void"
}

// Follow local bindings only. A module path alone does not establish how an
// imported value is used, especially for colocated helpers and shared barrels.
function importUses(source, node) {
  const owner = node.parent.type === "AwaitExpression" ? node.parent.parent : node.parent
  if (owner.type === "VariableDeclarator") return source.getDeclaredVariables(owner)
  if (owner.type !== "MemberExpression" || owner.property.name !== "then") return []
  const callback = owner.parent.arguments?.[0]
  if (!callback?.params?.length) return []
  return source.getDeclaredVariables(callback).filter(v => v.defs[0]?.type === "Parameter")
}

function componentArgument(source, call) {
  const fn = call.callee
  if (fn.type === "MemberExpression") {
    return fn.property.name === "createElement" && imported(source, fn.object)?.[0] === "react"
  }
  const [from, method] = imported(source, fn) ?? []
  if (from === "react" && method === "createElement") return true
  if (fn.type !== "Identifier") return false
  const def = variable(source, fn)?.defs[0]?.node
  return def?.id?.type === "ArrayPattern" && def.id.elements[1]?.name === fn.name
}

function readValues(bindings) {
  const values = []
  for (const binding of bindings) {
    for (const ref of binding.references) {
      if (!ref.isRead()) continue
      const id = ref.identifier
      values.push(id.parent.type === "MemberExpression" && id.parent.object === id ? id.parent : id)
    }
  }
  return values
}

function usage(source, node) {
  const values = readValues(importUses(source, node)).flatMap(value => {
    const declaration = value.parent
    if (declaration.type !== "VariableDeclarator" || declaration.init !== value) return value
    const reads = readValues(source.getDeclaredVariables(declaration))
    return reads.length ? reads : value
  })
  let callsOnly = values.length > 0
  for (const value of values) {
    const parent = value.parent
    if (parent.type === "CallExpression" && parent.callee === value) continue
    callsOnly = false
    if (value.type === "JSXIdentifier" || parent.type === "JSXOpeningElement" ||
        parent.type === "JSXMemberExpression" ||
        parent.type === "CallExpression" && componentArgument(source, parent) ||
        parent.type === "ArrowFunctionExpression" && parent.parent.type === "CallExpression" &&
          parent.parent.callee.type !== "MemberExpression") return "component"
  }
  return callsOnly ? "utility" : "unknown"
}

export const communityComponentLoading = {
  meta: {
    type: "problem",
    schema: [],
    messages: { unsupported: "Use createPreloadableLazy from @/lib/preloadable-lazy for community components so loading, retry and dismissal stay local." },
  },
  create(context) {
    const file = relative(src, context.filename).split(sep).join("/")
    if (!/^(?:(?:components|hooks|lib|contexts|stores)\/community\/|app\/c\/|components\/avatar\/bot-avatar-picker-dialog\.tsx$)/.test(file)) return {}
    const source = context.sourceCode
    const report = node => context.report({ node, messageId: "unsupported" })
    function reactObject(node) {
      const [from, name] = imported(source, node) ?? []
      return from === "react" && name === "default"
    }
    return {
      ImportDeclaration(node) {
        if (node.importKind === "type") return
        for (const spec of node.specifiers) {
          if (spec.importKind === "type") continue
          if (node.source.value === "next/dynamic" ||
              (node.source.value === "react" && spec.imported?.name === "lazy")) report(spec)
        }
      },
      ExportNamedDeclaration(node) {
        if (!node.source || node.exportKind === "type") return
        for (const spec of node.specifiers) {
          if (spec.exportKind === "type") continue
          const name = spec.local.name ?? spec.local.value
          if ((node.source.value === "react" && name === "lazy") ||
              (node.source.value === "next/dynamic" && name === "default")) report(spec)
        }
      },
      MemberExpression(node) {
        if ((node.computed ? node.property.value : node.property.name) === "lazy" && reactObject(node.object)) report(node)
      },
      VariableDeclarator(node) {
        if (node.id.type !== "ObjectPattern" || !node.init || !reactObject(node.init)) return
        for (const prop of node.id.properties) {
          if ((prop.key?.name ?? prop.key?.value) === "lazy") report(prop)
        }
      },
      ImportExpression(node) {
        const path = node.source.value ?? node.source.quasis?.[0]?.value.cooked
        const use = usage(source, node)
        if (use === "utility") return
        if (path && use !== "component") {
          const target = path.startsWith("@/") ? path.slice(2) : relative(src, resolve(dirname(context.filename), path)).split(sep).join("/")
          if (!/^(components|app\/c)\//.test(target)) return
        }
        if (isWarmup(file, node) || approved(source, node)) return
        if (file === "components/community/messages/markdown/message-body.tsx" &&
            path === "./message-body-full" && isFactoryArgument(source, enclosingLoader(node), "createPreloadableResource")) return
        report(node)
      },
    }
  },
}
