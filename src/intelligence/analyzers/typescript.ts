import { createHash } from 'node:crypto';
import ts from 'typescript';
import type { AnalyzeContext, AnalyzeResult } from '../model.js';
import { evidenceRecord, observation, redactSensitiveValue, resolution, semanticEntity, semanticRelationship } from '../model.js';
import type { EvidenceRecord, Observation } from '../../types.js';
import { callbackIdentifier, callLeafName, destructuredParameterNames, templateTarget } from './typescriptBehavior.js';
import { buildSourceConditionGraphFacts } from '../sourceConditionGraph.js';

const UI_TAGS = new Set(['button', 'a', 'input', 'select', 'textarea', 'form', 'label']);
const SEMANTIC_DECLARATION_FIELD = 'developmentIntelligence';

function unwrap(node: ts.Expression | undefined): ts.Expression | undefined {
  let current = node;
  while (current && (
    ts.isAsExpression(current)
    || ts.isSatisfiesExpression?.(current)
    || ts.isParenthesizedExpression(current)
    || ts.isTypeAssertionExpression(current)
  )) current = current.expression;
  return current;
}

function variableFunctionExpression(node: ts.Expression | undefined): ts.ArrowFunction | ts.FunctionExpression | undefined {
  const current = unwrap(node);
  if (!current) return undefined;
  if (ts.isArrowFunction(current) || ts.isFunctionExpression(current)) return current;
  if (!ts.isCallExpression(current) || callLeafName(current.expression) !== 'useCallback') return undefined;
  const callback = unwrap(current.arguments[0]);
  return callback && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) ? callback : undefined;
}

function staticString(node: ts.Expression | undefined): string | undefined {
  const current = unwrap(node);
  return current && ts.isStringLiteralLike(current) ? current.text : undefined;
}

function staticJsxClassNames(initializer: ts.JsxAttributeValue | undefined): string[] {
  let value: string | undefined;
  if (initializer && ts.isStringLiteralLike(initializer)) value = initializer.text;
  else if (initializer && ts.isJsxExpression(initializer) && initializer.expression) value = staticString(initializer.expression);
  if (!value) return [];
  return [...new Set(value.split(/\s+/u).map(item => item.trim()).filter(Boolean))];
}

function scalar(node: ts.Expression): unknown | undefined {
  const current = unwrap(node) ?? node;
  if (ts.isStringLiteralLike(current)) return current.text;
  if (ts.isNumericLiteral(current)) return Number(current.text);
  if (current.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (current.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (current.kind === ts.SyntaxKind.NullKeyword) return null;
  if (ts.isArrayLiteralExpression(current)) {
    const values = current.elements.map(element => ts.isExpression(element) ? scalar(element) : undefined);
    if (values.every(value => value !== undefined)) return values;
  }
  return undefined;
}

function propertyName(node: ts.PropertyName | undefined): string | undefined {
  if (!node) return undefined;
  if (ts.isIdentifier(node) || ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)) return node.text;
  return undefined;
}

function objectProperties(node: ts.Expression | undefined): Map<string, ts.Expression> {
  const current = unwrap(node);
  if (!current || !ts.isObjectLiteralExpression(current)) return new Map();
  const output = new Map<string, ts.Expression>();
  for (const property of current.properties) {
    if (!ts.isPropertyAssignment(property) && !ts.isShorthandPropertyAssignment(property)) continue;
    const name = propertyName(property.name);
    if (!name) continue;
    output.set(name, ts.isPropertyAssignment(property) ? property.initializer : property.name);
  }
  return output;
}

function semanticId(kind: string, id: string): string {
  return id.startsWith(`${kind}:`) ? id : `${kind}:${id}`;
}

function safeIdentityPart(value: string): string {
  return value.replace(/[^a-zA-Z0-9_.@/\-[\]]+/g, '_');
}

function hasBody(node: ts.Node): boolean {
  return (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) ? Boolean(node.body) : false;
}

function sameOverloadFamily(left: ts.Node, right: ts.Node): boolean {
  const functions = ts.isFunctionDeclaration(left) && ts.isFunctionDeclaration(right);
  const methods = ts.isMethodDeclaration(left) && ts.isMethodDeclaration(right);
  return (functions || methods) && (!hasBody(left) || !hasBody(right));
}

export function analyzeTypeScript(context: AnalyzeContext): AnalyzeResult {
  const sourceFile = ts.createSourceFile(
    context.locatorBase,
    context.text,
    ts.ScriptTarget.Latest,
    true,
    context.locatorBase.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const sourceSha256 = createHash('sha256').update(context.text).digest('hex');
  const observations: Observation[] = [];
  const resolutions = [] as ReturnType<typeof resolution>[];
  const evidence: EvidenceRecord[] = [];
  const symbols = new Map<string, Observation[]>();
  const symbolsByIdentity = new Map<string, { observation: Observation; declaration: ts.Node }>();
  const identityCollisions = new Map<string, number>();
  const pendingHandlers: Array<{ ui: Observation; handler: string; line: number; ownerId: string | null }> = [];
  const pendingInlineEvents: Array<{ point: Observation; offset: number; line: number; strategy?: string }> = [];
  const pendingReferences: Array<{ from: Observation; targetName: string; kind: string; line: number }> = [];
  // An inline function expression occurs in source even when its recipient
  // never invokes it. Do not infer receiver behavior from the argument site.
  const pendingCallbackArguments: Array<{
    owner: Observation; callStart: number; callLine: number;
    callbackStart: number; callbackLine: number; argumentIndex: number;
    property: string | null; registeredHandlerId: string | null;
  }> = [];
  const functionStack: Observation[] = [];
  const scopeStack: string[] = [];
  const componentPropsByOwner = new Map<string, Set<string>>();
  const stateSetters = new Map<string, { state: string; binding: Observation }>();
  const routerBindings = new Set<string>();
  // Only a uniquely declared top-level local wrapper whose body directly
  // invokes the destructured callback proves invocation. Argument passage alone
  // and any shadowed, imported or higher-order binding remain unresolved.
  const localWrappers = new Map<string, ts.FunctionDeclaration[]>();
  for (const statement of sourceFile.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name && statement.body) {
      const matches = localWrappers.get(statement.name.text) ?? [];
      matches.push(statement);
      localWrappers.set(statement.name.text, matches);
    }
  }
  const invokedProperty = (wrapper: ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression, key: string): boolean => {
    const first = wrapper.parameters[0];
    if (!first || !ts.isObjectBindingPattern(first.name)) return false;
    const bound = first.name.elements.find(element => element.propertyName
      ? element.propertyName.getText(sourceFile) === key && ts.isIdentifier(element.name) && !element.initializer
      : ts.isIdentifier(element.name) && element.name.text === key && !element.initializer);
    if (!bound || !ts.isIdentifier(bound.name)) return false;
    let called = false;
    let rebound = false;
    const callbackName = bound.name.text;
    const inspect = (node: ts.Node): void => {
      if (ts.isFunctionLike(node) && node !== wrapper) return;
      if (ts.isVariableDeclaration(node) && (ts.isIdentifier(node.name) ? node.name.text === callbackName : node.name.getText(sourceFile).includes(callbackName))) rebound = true;
      if (ts.isBindingElement(node) && ts.isIdentifier(node.name) && node.name.text === callbackName && node !== bound) rebound = true;
      if (ts.isBinaryExpression(node) && ts.isIdentifier(node.left) && node.left.text === callbackName
        && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) rebound = true;
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === callbackName) called = true;
      ts.forEachChild(node, inspect);
    };
    inspect(wrapper.body!);
    return called && !rebound;
  };


  const lineOf = (node: ts.Node) => sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
  const locator = (node: ts.Node, suffix = '') => `${context.locatorBase}:${lineOf(node)}${suffix}`;

  const addSymbol = (name: string, kind: string, node: ts.Node, identityScope?: string) => {
    const qualified = [...scopeStack, ...(identityScope ? [identityScope] : []), name].join('.');
    const baseId = `symbol:${context.locatorBase}#${safeIdentityPart(kind)}:${safeIdentityPart(qualified)}`;
    const existing = symbolsByIdentity.get(baseId);
    if (existing && sameOverloadFamily(existing.declaration, node)) return existing.observation;

    const collision = existing ? (identityCollisions.get(baseId) ?? 1) + 1 : 1;
    identityCollisions.set(baseId, collision);
    const id = existing ? `${baseId}~${collision}` : baseId;
    const obs = observation({
      id,
      sourceId: context.source.id,
      kind,
      locator: locator(node),
      name,
      field: 'identifier',
      value: name,
      layer: 'structural',
      checkpoint: false,
    });
    observations.push(obs);
    symbolsByIdentity.set(id, { observation: obs, declaration: node });
    if (!existing) symbolsByIdentity.set(baseId, { observation: obs, declaration: node });
    const bucket = symbols.get(name) ?? [];
    bucket.push(obs);
    symbols.set(name, bucket);
    return obs;
  };

  const flattenObject = (owner: Observation, object: ts.ObjectLiteralExpression, prefix = '') => {
    for (const property of object.properties) {
      if (!ts.isPropertyAssignment(property) || (!ts.isIdentifier(property.name) && !ts.isStringLiteralLike(property.name))) continue;
      const key = property.name.text;
      const field = prefix ? `${prefix}.${key}` : key;
      const value = scalar(property.initializer);
      if (value !== undefined) {
        const redacted = redactSensitiveValue(field, value);
        const obs = observation({
          sourceId: context.source.id,
          kind: 'declared-field',
          locator: locator(property, `:${field}`),
          field,
          name: key,
          value: redacted.value,
          ...(redacted.raw ? { raw: redacted.raw } : {}),
          layer: 'representation',
          checkpoint: false,
        });
        observations.push(obs);
        resolutions.push(resolution({
          from: owner.id,
          to: obs.id,
          kind: 'declares',
          strategy: 'syntax',
          confidence: 1,
          status: 'resolved',
          evidence: [`${context.locatorBase}:${lineOf(property)}`],
          layer: 'representation',
          checkpoint: false,
        }));
      } else if (ts.isObjectLiteralExpression(unwrap(property.initializer) ?? property.initializer) && prefix.split('.').length < 3) {
        flattenObject(owner, unwrap(property.initializer)! as ts.ObjectLiteralExpression, field);
      }
    }
  };

  const functionOwner = () => functionStack.at(-1) ?? null;

  // Source-verified local catch returns become ordinary structural graph facts.
  // This observes a literal return, NOT a guarantee that catch runs, reaches
  // that statement, or produces any external provider effect.
  // Both try- and catch-return facts use the same fail-closed literal predicate.
  // Only scalar non-string properties are written to the canonical graph.
  const literalReturnOutcome = (last: ts.ReturnStatement): Record<string, number | boolean | null> | null => {
    const returned = unwrap(last.expression);
    if (!returned || !ts.isObjectLiteralExpression(returned)
      || returned.properties.length < 1 || returned.properties.length > 12) return null;
    const outcome: Record<string, number | boolean | null> = {};
    for (const property of returned.properties) {
      if (!ts.isPropertyAssignment(property)) return null;
      const name = propertyName(property.name);
      if (!name || Object.hasOwn(outcome, name)) return null;
      const value = scalar(property.initializer);
      if (value === undefined || typeof value === 'string'
        || (value !== null && typeof value === 'object')) return null;
      outcome[name] = redactSensitiveValue(name, value).value as number | boolean | null;
    }
    return outcome;
  };

  const emitCatchReturn = (statement: ts.TryStatement, owner: Observation): void => {
    if (!statement.catchClause || statement.finallyBlock) return;
    // Never promote positive proof from an AST recovered through parse errors.
    const parsed = sourceFile as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] };
    if (parsed.parseDiagnostics?.length) return;
    const catchStatements = statement.catchClause.block.statements;
    const last = catchStatements.at(-1);
    if (!last || !ts.isReturnStatement(last)) return;
    const outcome = literalReturnOutcome(last);
    if (!outcome) return;
    const where = locator(last, ':catch-return');
    const proof = evidenceRecord({
      sourceId: context.source.id,
      kind: 'direct-catch-return-source',
      locator: where,
      field: 'offset:' + String(last.getStart(sourceFile)),
      message: 'Final direct catch statement returns a literal object; catch reachability and external effects are not proven.',
      value: { functionId: owner.id, outcome },
    });
    evidence.push(proof);
    const fact = observation({
      identity: [context.source.id, 'source-catch-return', owner.id, last.getStart(sourceFile)],
      sourceId: context.source.id,
      kind: 'source-catch-return',
      locator: where,
      name: 'Catch return in ' + (owner.name ?? 'callable'),
      field: 'catch-return',
      value: {
        functionId: owner.id,
        catchLine: lineOf(statement.catchClause),
        returnLine: lineOf(last),
        outcome,
        sourceOnly: true,
        guaranteedOnCatchEntry: false,
        runtimeObserved: false,
        exceptionCauseEstablished: false,
        finallyAbsent: true,
        proofRule: 'typescript-ast-direct-catch-return.v1',
      },
      layer: 'structural',
      checkpoint: false,
      evidenceIds: [proof.id],
    });
    observations.push(fact);
    resolutions.push(resolution({
      from: owner.id,
      to: fact.id,
      kind: 'catch-returns',
      strategy: 'typescript-ast-direct-catch-return.v1',
      confidence: 1,
      status: 'resolved',
      evidence: [where],
      evidenceIds: [proof.id],
      layer: 'structural',
      checkpoint: false,
    }));
  };


  // This is only a literal return statement INSIDE a try block. Earlier
  // statements can throw, a catch may run instead, and no runtime path is proven.
  // The already-established catch-return fact is deliberately independent.
  const emitTryReturn = (statement: ts.TryStatement, owner: Observation): void => {
    if (!statement.catchClause || statement.finallyBlock) return;
    const parsed = sourceFile as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] };
    if (parsed.parseDiagnostics?.length) return;
    const last = statement.tryBlock.statements.at(-1);
    if (!last || !ts.isReturnStatement(last)) return;
    const outcome = literalReturnOutcome(last);
    if (!outcome) return;
    const where = locator(last, ':try-return');
    const proofRule = 'typescript-ast-direct-try-return.v1';
    const proof = evidenceRecord({
      sourceId: context.source.id,
      kind: 'direct-try-return-source',
      locator: where,
      field: 'offset:' + String(last.getStart(sourceFile)),
      message: 'Final direct try statement returns a literal object; try completion, catch behavior and provider effects are not proven.',
      value: { functionId: owner.id, outcome },
    });
    evidence.push(proof);
    const fact = observation({
      identity: [context.source.id, 'source-try-return', owner.id, last.getStart(sourceFile)],
      sourceId: context.source.id,
      kind: 'source-try-return',
      locator: where,
      name: 'Try return in ' + (owner.name ?? 'callable'),
      field: 'try-return',
      value: {
        functionId: owner.id,
        tryLine: lineOf(statement.tryBlock),
        returnLine: lineOf(last),
        outcome,
        sourceOnly: true,
        guaranteedOnTryEntry: false,
        runtimeObserved: false,
        tryCompletionProven: false,
        finallyAbsent: true,
        proofRule,
      },
      layer: 'structural',
      checkpoint: false,
      evidenceIds: [proof.id],
    });
    observations.push(fact);
    resolutions.push(resolution({
      from: owner.id,
      to: fact.id,
      kind: 'try-returns',
      strategy: proofRule,
      confidence: 1,
      status: 'resolved',
      evidence: [where],
      evidenceIds: [proof.id],
      layer: 'structural',
      checkpoint: false,
    }));
  };

  const parseSemanticDeclaration = (outer: ts.ObjectLiteralExpression): void => {
    const outerProps = objectProperties(outer);
    const semanticExpression = outerProps.get(SEMANTIC_DECLARATION_FIELD);
    const semanticObject = unwrap(semanticExpression);
    if (!semanticObject || !ts.isObjectLiteralExpression(semanticObject)) return;
    const props = objectProperties(semanticObject);
    const kind = staticString(props.get('kind'));
    const declaredId = staticString(props.get('id'));
    if (!kind || !declaredId) return;
    const entityId = semanticId(kind, declaredId);
    const label = staticString(props.get('label')) ?? declaredId;
    const evidenceItem = evidenceRecord({
      sourceId: context.source.id,
      kind: 'semantic-declaration',
      locator: locator(semanticObject),
      message: `Declared current ${kind} ${entityId}`,
      field: SEMANTIC_DECLARATION_FIELD,
      value: { kind, id: entityId },
    });
    evidence.push(evidenceItem);

    const value: Record<string, unknown> = { id: entityId, kind, label };
    for (const [key, expression] of props) {
      if (['id', 'kind', 'label', 'relationships'].includes(key)) continue;
      const parsed = scalar(expression);
      if (parsed !== undefined) value[key] = redactSensitiveValue(key, parsed).value;
    }
    observations.push(semanticEntity({
      id: entityId,
      sourceId: context.source.id,
      kind,
      locator: locator(semanticObject),
      name: label,
      value,
      evidenceIds: [evidenceItem.id],
      tags: ['declared'],
    }));

    const relationshipsExpression = unwrap(props.get('relationships'));
    if (relationshipsExpression && ts.isArrayLiteralExpression(relationshipsExpression)) {
      for (const item of relationshipsExpression.elements) {
        if (!ts.isExpression(item)) continue;
        const relationshipObject = unwrap(item);
        if (!relationshipObject || !ts.isObjectLiteralExpression(relationshipObject)) continue;
        const relationshipProps = objectProperties(relationshipObject);
        const relationshipKind = staticString(relationshipProps.get('kind'));
        const target = staticString(relationshipProps.get('to'));
        if (!relationshipKind || !target) continue;
        resolutions.push(semanticRelationship({
          from: entityId,
          to: target,
          kind: relationshipKind,
          evidence: [locator(relationshipObject)],
          evidenceIds: [evidenceItem.id],
          strategy: 'source-adjacent-declaration',
        }));
      }
    }
  };

  const visit = (node: ts.Node): void => {
    let pushedFunction = false;
    let pushedScope = false;

    // Declarative tool registries can expose the same source relationship as
    // a registration call. Keep the registration distinct from its inline
    // handler; the handler's body is analyzed as its own callable below.
    if (ts.isObjectLiteralExpression(node) && ts.isArrayLiteralExpression(node.parent)) {
      const properties = objectProperties(node);
      const name = staticString(properties.get('name'));
      const description = staticString(properties.get('description'));
      const handler = unwrap(properties.get('handler'));
      if (name && properties.has('inputSchema') && handler && (ts.isArrowFunction(handler) || ts.isFunctionExpression(handler))) {
        const registration = observation({ sourceId: context.source.id, kind: 'tool-registration',
          locator: locator(node, ':tool-registration'), name, field: 'tool',
          value: { name, ...(description ? { description } : {}) },
          raw: description ?? name, layer: 'representation', checkpoint: false });
        observations.push(registration);
        resolutions.push(resolution({ from: registration.id,
          to: `symbol:${context.locatorBase}#function:isolated-callback-${handler.getStart(sourceFile)}`,
          kind: 'handled_by', strategy: 'declarative-tool-handler', confidence: 1,
          status: 'resolved', evidence: [registration.locator, locator(handler)],
          layer: 'representation', checkpoint: false }));
      }
    }

    if (ts.isFunctionDeclaration(node) && node.name) {
      const symbol = addSymbol(node.name.text, 'function', node);
      const props = destructuredParameterNames(node.parameters);
      if (props.size) componentPropsByOwner.set(symbol.id, props);
      functionStack.push(symbol);
      scopeStack.push(node.name.text);
      pushedFunction = true;
      pushedScope = true;
    } else if (ts.isMethodDeclaration(node) && node.name && ts.isIdentifier(node.name)) {
      const memberScope = node.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.StaticKeyword) ? 'static' : 'instance';
      const symbol = addSymbol(node.name.text, 'method', node, memberScope);
      functionStack.push(symbol);
      scopeStack.push(`${memberScope}:${node.name.text}`);
      pushedFunction = true;
      pushedScope = true;
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const functionExpression = variableFunctionExpression(node.initializer);
      if (functionExpression) {
        const parentFunction = functionOwner();
        const nested = addSymbol(node.name.text, 'function', node);
        const props = destructuredParameterNames(functionExpression.parameters);
        if (props.size) componentPropsByOwner.set(nested.id, props);
        if (parentFunction) resolutions.push(resolution({ from: parentFunction.id, to: nested.id, kind: 'contains', strategy: 'syntax', confidence: 1, status: 'resolved', evidence: [`${context.locatorBase}:${lineOf(node)}`], layer: 'structural', checkpoint: false }));
        functionStack.push(nested);
        scopeStack.push(node.name.text);
        pushedFunction = true;
        pushedScope = true;
      }
    } else if (ts.isClassDeclaration(node) && node.name) {
      addSymbol(node.name.text, 'class', node);
      scopeStack.push(node.name.text);
      pushedScope = true;
    } else if (ts.isInterfaceDeclaration(node)) addSymbol(node.name.text, 'interface', node);
    else if (ts.isTypeAliasDeclaration(node)) addSymbol(node.name.text, 'type', node);

    // Attribute inline MCP handler body calls to the concrete registered
    // callback instead of the surrounding registration factory.
    if ((ts.isArrowFunction(node) || ts.isFunctionExpression(node))
        && ts.isCallExpression(node.parent)
        && node.parent.arguments[2] === node
        && node.parent.expression.getText(sourceFile).endsWith('.registerTool')) {
      const callbackId = `symbol:${context.locatorBase}#function:mcp-handler-${lineOf(node.parent)}-${node.parent.getStart(sourceFile)}`;
      const callback = observations.find(item => item.id === callbackId);
      if (callback) {
        functionStack.push(callback);
        scopeStack.push(`mcp-handler:${lineOf(node.parent)}`);
        pushedFunction = true;
        pushedScope = true;
      }
    }

    if ((ts.isArrowFunction(node) || ts.isFunctionExpression(node))
      && ts.isPropertyAssignment(node.parent)
      && node.parent.initializer === node
      && ts.isObjectLiteralExpression(node.parent.parent)
      && ts.isCallExpression(node.parent.parent.parent)
      && node.parent.parent.parent.arguments[0] === node.parent.parent
      && ts.isIdentifier(node.parent.parent.parent.expression)) {
      const call = node.parent.parent.parent;
      const key = propertyName(node.parent.name);
      const wrapperName = call.expression.getText(sourceFile);
      // Resolve a const function expression only when it is declared earlier
      // in the same lexical statement block as the call. Do not cross an
      // import, parameter, sibling block or ambiguous binding.
      const block = (() => {
        let ancestor: ts.Node | undefined = call.parent;
        while (ancestor && !ts.isBlock(ancestor) && ancestor !== sourceFile) ancestor = ancestor.parent;
        return ancestor;
      })();
      const constWrappers = block && (ts.isBlock(block) || ts.isSourceFile(block))
        ? block.statements.flatMap(statement => ts.isVariableStatement(statement)
          && (statement.declarationList.flags & ts.NodeFlags.Const) !== 0
          ? statement.declarationList.declarations.flatMap(declaration => {
              if (!ts.isIdentifier(declaration.name) || declaration.name.text !== wrapperName
                  || declaration.getStart(sourceFile) >= call.getStart(sourceFile)) return [];
              const expression = variableFunctionExpression(declaration.initializer);
              return expression ? [expression] : [];
            }) : [])
        : [];
      const wrappers = constWrappers.length ? constWrappers : (localWrappers.get(wrapperName) ?? []);
      const hasCompetingBinding = (() => {
        let competing = false;
        const inspect = (item: ts.Node): void => {
          if (item !== wrappers[0] && !(ts.isVariableDeclaration(item) && variableFunctionExpression(item.initializer) === wrappers[0]) && ((ts.isFunctionDeclaration(item) && item.name?.text === wrapperName)
            || (ts.isVariableDeclaration(item) && ts.isIdentifier(item.name) && item.name.text === wrapperName)
            || (ts.isParameter(item) && (ts.isIdentifier(item.name) ? item.name.text === wrapperName : item.name.getText(sourceFile).includes(wrapperName)))
            || (ts.isBindingElement(item) && ts.isIdentifier(item.name) && item.name.text === wrapperName)
            || (ts.isClassDeclaration(item) && item.name?.text === wrapperName)
            || (ts.isImportSpecifier(item) && item.name.text === wrapperName))) competing = true;
          ts.forEachChild(item, inspect);
        };
        inspect(sourceFile);
        return competing;
      })();
      const lexicalShadow = (() => {
        // A same-named declaration anywhere outside the selected top-level
        // wrapper may shadow the apparent callee. Refuse uncertain bindings.
        const declarations = (sourceFile.statements.filter(statement => ts.isVariableStatement(statement))
          .flatMap(statement => statement.declarationList.declarations)
          .filter(declaration => ts.isIdentifier(declaration.name) && declaration.name.text === wrapperName));
        if (declarations.length) return true;
        let cursor: ts.Node | undefined = call.parent;
        while (cursor && cursor !== sourceFile) {
          if (ts.isFunctionLike(cursor) && cursor.parameters.some(param => ts.isIdentifier(param.name) && param.name.text === wrapperName)) return true;
          cursor = cursor.parent;
        }
        return false;
      })();
      if (key && wrappers.length === 1 && !lexicalShadow && !hasCompetingBinding && invokedProperty(wrappers[0]!, key)) {
        const localCallback = observation({
          id: `symbol:${context.locatorBase}#function:callback-${node.getStart(sourceFile)}`,
          sourceId: context.source.id, kind: 'function', locator: locator(node),
          name: `${key} callback`, field: 'identifier',
          value: { property: key, invokedBy: wrapperName },
          layer: 'structural', checkpoint: false,
        });
        observations.push(localCallback);
        const caller = functionOwner();
        if (caller) resolutions.push(resolution({
          from: caller.id, to: localCallback.id, kind: 'invokes',
          strategy: 'local-callback-invocation', confidence: 1,
          status: 'resolved', evidence: [locator(call), locator(wrappers[0]!)],
          layer: 'structural', checkpoint: false,
        }));
        functionStack.push(localCallback);
        scopeStack.push(`callback:${node.getStart(sourceFile)}`);
        pushedFunction = true;
        pushedScope = true;
      }
    }

    // An assignment names a function even when it is not a declaration or a
    // higher-order callback. Keep the assigned subject and its own body so
    // its conditions, effects and references remain navigable together.
    if ((ts.isArrowFunction(node) || ts.isFunctionExpression(node)) && !pushedFunction
      && ts.isBinaryExpression(node.parent) && node.parent.right === node
      && node.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken
      && (ts.isPropertyAccessExpression(node.parent.left) || ts.isElementAccessExpression(node.parent.left))) {
      const name = node.parent.left.getText(sourceFile);
      const assigned = addSymbol(name, 'function', node.parent);
      functionStack.push(assigned);
      scopeStack.push(name);
      pushedFunction = true;
      pushedScope = true;
    }

    // Function expressions always create their own execution boundary, even
    // if no higher-order invocation has been proven. Without this, a merely
    // passed callback's calls would be falsely attributed to its creator.
    if ((ts.isArrowFunction(node) || ts.isFunctionExpression(node)) && !pushedFunction
      && !(ts.isVariableDeclaration(node.parent) && variableFunctionExpression(node.parent.initializer) === node)
      && !(ts.isCallExpression(node.parent) && ts.isVariableDeclaration(node.parent.parent)
        && variableFunctionExpression(node.parent.parent.initializer) === node)) {
      const isolated = observation({
        id: `symbol:${context.locatorBase}#function:isolated-callback-${node.getStart(sourceFile)}`,
        sourceId: context.source.id, kind: 'function', locator: locator(node),
        name: 'callback', field: 'identifier',
        value: {}, layer: 'structural', checkpoint: false,
      });
      observations.push(isolated);
      functionStack.push(isolated);
      scopeStack.push(`isolated:${node.getStart(sourceFile)}`);
      pushedFunction = true;
      pushedScope = true;
    }

    if (ts.isObjectLiteralExpression(node)) parseSemanticDeclaration(node);

    if (ts.isVariableDeclaration(node) && node.initializer) {
      const initializer = unwrap(node.initializer) ?? node.initializer;
      const initialValue = scalar(initializer);
      if (ts.isIdentifier(node.name) && initialValue !== undefined) {
        const binding = observation({ sourceId: context.source.id, kind: 'state-binding',
          locator: locator(node, ':initializer'), name: node.name.text, field: 'initial-value',
          raw: initializer.getText(sourceFile), value: { state: node.name.text, initialValue, initializer: initializer.getText(sourceFile) },
          layer: 'structural', checkpoint: false });
        observations.push(binding);
        const owner = functionOwner();
        if (owner) resolutions.push(resolution({ from: owner.id, to: binding.id, kind: 'declares-state', strategy: 'typescript-initializer-syntax', confidence: 1, status: 'resolved', evidence: [locator(node)], layer: 'structural', checkpoint: false }));
      }
      if (ts.isArrayBindingPattern(node.name) && ts.isCallExpression(initializer) && callLeafName(initializer.expression) === 'useState') {
        const stateElement = node.name.elements[0];
        const setterElement = node.name.elements[1];
        if (stateElement && setterElement && ts.isBindingElement(stateElement) && ts.isBindingElement(setterElement) && ts.isIdentifier(stateElement.name) && ts.isIdentifier(setterElement.name)) {
          const state = stateElement.name.text;
          const setter = setterElement.name.text;
          const binding = observation({ sourceId: context.source.id, kind: 'state-binding', locator: locator(node, ':state'), name: state, field: 'state', value: { state, setter }, layer: 'representation', checkpoint: false });
          observations.push(binding);
          stateSetters.set(setter, { state, binding });
          const owner = functionOwner();
          if (owner) resolutions.push(resolution({ from: owner.id, to: binding.id, kind: 'declares-state', strategy: 'syntax', confidence: 1, status: 'resolved', evidence: [`${context.locatorBase}:${lineOf(node)}`], layer: 'representation', checkpoint: false }));
        }
      }
      if (ts.isIdentifier(node.name) && ts.isCallExpression(initializer) && callLeafName(initializer.expression) === 'useRouter') routerBindings.add(node.name.text);
    }

    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && ts.isObjectLiteralExpression(unwrap(node.initializer) ?? node.initializer)) {
      const owner = symbols.get(node.name.text)?.[0] ?? addSymbol(node.name.text, 'declaration', node);
      flattenObject(owner, unwrap(node.initializer)! as ts.ObjectLiteralExpression);
    }
    if (ts.isReturnStatement(node) && node.expression && ts.isObjectLiteralExpression(unwrap(node.expression) ?? node.expression)) {
      const owner = functionOwner();
      if (owner) flattenObject(owner, unwrap(node.expression)! as ts.ObjectLiteralExpression);
    }
    if (ts.isArrowFunction(node) && ts.isObjectLiteralExpression(unwrap(node.body as ts.Expression) ?? node.body)) {
      const owner = functionOwner();
      if (owner) flattenObject(owner, unwrap(node.body as ts.Expression)! as ts.ObjectLiteralExpression);
    }

    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
      const opening = ts.isJsxElement(node) ? node.openingElement : node;
      const tagName = opening.tagName.getText(sourceFile);
      const attrs = opening.attributes.properties.filter(ts.isJsxAttribute);
      const classAttr = attrs.find(attr => attr.name.getText(sourceFile) === 'className');
      const classNames = staticJsxClassNames(classAttr?.initializer);
      if (classAttr && classNames.length) {
        const classRef = observation({
          sourceId: context.source.id,
          kind: 'css-class-reference',
          locator: locator(classAttr, ':className'),
          name: `${tagName}.className`,
          field: 'css-class',
          value: { tag: tagName, classes: classNames },
          layer: 'representation',
          checkpoint: false,
        });
        observations.push(classRef);
        const owner = functionOwner();
        if (owner) resolutions.push(resolution({
          from: owner.id,
          to: classRef.id,
          kind: 'uses_classes',
          strategy: 'syntax',
          confidence: 1,
          status: 'resolved',
          evidence: [`${context.locatorBase}:${lineOf(classAttr)}`],
          layer: 'representation',
          checkpoint: false,
        }));
      }
      const eventAttrs = attrs.filter(attr => /^on(?:Click|DoubleClick|Submit|Select|Change|Input|BeforeInput|Pointer(?:Down|Move|Up|Cancel|Enter|Leave)|Drag(?:Start|End|Enter|Leave|Over)?|Drop|Key(?:Down|Up|Press)|Focus|Blur|Touch(?:Start|Move|End|Cancel)|Mouse(?:Down|Move|Up|Enter|Leave|Over|Out)|Scroll|Wheel|ContextMenu)(?:Capture)?$/u.test(attr.name.getText(sourceFile)));
      if (UI_TAGS.has(tagName.toLowerCase()) || (/^[a-z]/u.test(tagName) && eventAttrs.length > 0)) {
        const aria = attrs.find(attr => attr.name.getText(sourceFile) === 'aria-label');
        const href = attrs.find(attr => attr.name.getText(sourceFile) === 'href');

        let label: string | undefined;
        if (aria?.initializer && ts.isStringLiteralLike(aria.initializer)) label = aria.initializer.text;
        if (!label && ts.isJsxElement(node)) {
          const text = node.children.filter(ts.isJsxText).map(child => child.text).join(' ').replace(/\s+/g, ' ').trim();
          if (text) label = text;
        }
        const hrefValue = href?.initializer && ts.isStringLiteralLike(href.initializer) ? href.initializer.text : undefined;
        const uiOwner = [...functionStack].reverse().find(item => item.name && item.name !== 'callback');
        const ui = observation({ sourceId: context.source.id, kind: 'ui-element', locator: locator(opening, `:${tagName}`), name: label ?? tagName, field: 'element', value: { tag: tagName, label: label ?? null, href: hrefValue ?? null, owner: uiOwner?.id ?? null, events: eventAttrs.map(attr => attr.name.getText(sourceFile)) }, tags: ['interaction-point', 'human'], layer: 'representation', checkpoint: false });
        observations.push(ui);
        if (uiOwner) resolutions.push(resolution({ from: uiOwner.id, to: ui.id, kind: 'contains', strategy: 'jsx-lexical-owner',
          confidence: 1, status: 'resolved', evidence: [locator(opening)], layer: 'representation', checkpoint: false }));
        for (const spread of opening.attributes.properties.filter(ts.isJsxSpreadAttribute)) {
          const expression = spread.expression.getText(sourceFile);
          const sourceOffset = spread.getStart(sourceFile);
          const binding = observation({ sourceId: context.source.id, kind: 'jsx-prop-spread',
            locator: locator(spread, `:spread-offset-${sourceOffset}`), name: expression, field: 'spread',
            value: { expression, sourceOffset }, layer: 'representation', checkpoint: false });
          observations.push(binding);
          resolutions.push(resolution({ from: ui.id, to: binding.id, kind: 'spreads-properties', strategy: 'jsx-spread-syntax', confidence: 1,
            status: 'resolved', evidence: [locator(spread)], layer: 'representation', checkpoint: false }));
        }
        if (hrefValue) {
          const route = observation({ sourceId: context.source.id, kind: 'route-reference', locator: locator(opening, ':href'), name: hrefValue, field: 'href', value: hrefValue, layer: 'representation', checkpoint: false });
          observations.push(route);
          resolutions.push(resolution({ from: ui.id, to: route.id, kind: 'links_to', strategy: 'syntax', confidence: 1, status: 'resolved', evidence: [`${context.locatorBase}:${lineOf(opening)}`], layer: 'representation', checkpoint: false }));
        }
        for (const attr of eventAttrs) {
          if (!attr.initializer || !ts.isJsxExpression(attr.initializer) || !attr.initializer.expression) continue;
          const expression = attr.initializer.expression;
          const prop = attr.name.getText(sourceFile);
          const handler = callbackIdentifier(expression);
          const binding = observation({ sourceId: context.source.id, kind: 'interaction-handler', locator: locator(attr, `:${tagName}.${prop}`), name: `${tagName}.${prop}`, field: 'event', value: { component: tagName, prop, handler: handler ?? null, expression: expression.getText(sourceFile) }, tags: ['interaction-mechanism'], layer: 'representation', checkpoint: false });
          observations.push(binding);
          resolutions.push(resolution({ from: ui.id, to: binding.id, kind: 'has-interaction', strategy: 'jsx-event-syntax', confidence: 1, status: 'resolved', evidence: [locator(attr)], layer: 'representation', checkpoint: false }));
          const eventExpression = unwrap(expression) ?? expression;
          if (handler && ts.isIdentifier(eventExpression)) {
            pendingReferences.push({ from: binding, targetName: handler, kind: 'binds_to', line: lineOf(attr) });
            pendingHandlers.push({ ui, handler, line: lineOf(attr), ownerId: functionOwner()?.id ?? null });
          } else if (ts.isArrowFunction(eventExpression) || ts.isFunctionExpression(eventExpression)) {
            pendingInlineEvents.push({ point: binding, offset: eventExpression.getStart(sourceFile), line: lineOf(eventExpression) });
          }
        }
      }
      if (!UI_TAGS.has(tagName.toLowerCase()) && /^[A-Z]/u.test(tagName)) {
        for (const attr of attrs) {
          const prop = attr.name.getText(sourceFile);
          if (!/^on[A-Z]/u.test(prop) || !attr.initializer || !ts.isJsxExpression(attr.initializer) || !attr.initializer.expression) continue;
          const expression = unwrap(attr.initializer.expression) ?? attr.initializer.expression;
          const inline = ts.isArrowFunction(expression) || ts.isFunctionExpression(expression);
          const handler = inline ? undefined : callbackIdentifier(expression);
          if (!inline && !handler) continue;
          const binding = observation({ sourceId: context.source.id, kind: 'component-prop-binding', locator: locator(attr, `:${tagName}.${prop}`), name: `${tagName}.${prop}`, field: 'component-prop', value: { component: tagName, prop, handler: handler ?? null }, layer: 'representation', checkpoint: false });
          observations.push(binding);
          if (handler) pendingReferences.push({ from: binding, targetName: handler, kind: 'binds_to', line: lineOf(attr) });
          else pendingInlineEvents.push({ point: binding, offset: expression.getStart(sourceFile), line: lineOf(expression), strategy: 'jsx-component-prop-callback-syntax' });
        }
      }
    }

    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
      && node.expression.name.text === 'addEventListener' && node.arguments.length >= 2) {
      const event = staticString(node.arguments[0]);
      if (event) {
        const receiver = node.expression.expression.getText(sourceFile);
        const callback = node.arguments[1]!;
        const unwrapped = unwrap(callback) ?? callback;
        const handler = ts.isIdentifier(unwrapped) ? unwrapped.text : null;
        const point = observation({ sourceId: context.source.id, kind: 'dom-interaction',
          locator: locator(node, `:event-${event}`), name: `${receiver} ${event}`, field: 'event',
          value: { receiver, event, owner: [...functionStack].reverse().find(item => item.name && item.name !== 'callback')?.id ?? null, prop: `on${event.replace(/^(pointer|mouse|touch|key|drag)(down|move|up|cancel|enter|leave|start|end|over|press)$/u, (_, family: string, action: string) => family + action.charAt(0).toUpperCase() + action.slice(1)).replace(/^./u, character => character.toUpperCase())}`, handler, expression: callback.getText(sourceFile) },
          tags: ['interaction-point'], layer: 'representation', checkpoint: false });
        observations.push(point);
        const owner = functionOwner();
        if (owner) resolutions.push(resolution({ from: owner.id, to: point.id, kind: 'registers-interaction', strategy: 'dom-event-syntax', confidence: 1, status: 'resolved', evidence: [locator(node)], layer: 'representation', checkpoint: false }));
        if (handler) pendingReferences.push({ from: point, targetName: handler, kind: 'binds_to', line: lineOf(node) });
        else if (ts.isArrowFunction(unwrapped) || ts.isFunctionExpression(unwrapped)) {
          const offset = unwrapped.getStart(sourceFile);
          pendingInlineEvents.push({ point, offset, line: lineOf(unwrapped) });
        }
      }
    }

    if (ts.isCallExpression(node)) {
      const owner = functionOwner();
      if (owner) {
        const offset = node.getStart(sourceFile), end = node.getEnd();
        const callee = node.expression.getText(sourceFile);
        const at = locator(node, `:call-offset-${offset}-${end}`);
        const proof = evidenceRecord({
          sourceId: context.source.id, kind: 'source-call-syntax', locator: at,
          field: `offset:${offset}:${end}`, value: { functionId: owner.id, callee, sourceSha256, sourceOnly: true },
          message: 'A call expression occurs in this callable; the target declaration is a separate binding question.',
        });
        const site = observation({
          identity: [context.source.id, owner.id, 'call-reference', offset, end],
          sourceId: context.source.id, kind: 'call-reference', locator: at,
          name: callee, field: 'call', raw: node.getText(sourceFile),
          value: { language: 'typescript', referenceKind: 'call', callee, sourceOffset: offset, sourceEnd: end,
            functionId: owner.id, sourceSha256, sourceOnly: true },
          evidenceIds: [proof.id], layer: 'structural', checkpoint: false,
        });
        evidence.push(proof);
        observations.push(site);
        resolutions.push(resolution({
          from: owner.id, to: site.id, kind: 'calls-site', strategy: 'typescript-call-syntax',
          status: 'resolved', confidence: 1, evidence: [at], evidenceIds: [proof.id],
          layer: 'structural', checkpoint: false,
        }));
      }
      const expressionText = node.expression.getText(sourceFile);
      // Recovered parse trees cannot establish an exact source fact.
      const parsed = sourceFile as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] };
      if (owner && !parsed.parseDiagnostics?.length) {
        for (const [argumentIndex, argument] of node.arguments.entries()) {
          const unwrapped = unwrap(argument) ?? argument;
          const capture = (callback: ts.ArrowFunction | ts.FunctionExpression, property: string | null): void => {
            pendingCallbackArguments.push({
              owner, callStart: node.getStart(sourceFile), callLine: lineOf(node),
              callbackStart: callback.getStart(sourceFile), callbackLine: lineOf(callback),
              argumentIndex, property,
              registeredHandlerId: expressionText.endsWith('.registerTool') && argumentIndex === 2
                ? `symbol:${context.locatorBase}#function:mcp-handler-${lineOf(node)}-${node.getStart(sourceFile)}`
                : null,
            });
          };
          if (ts.isArrowFunction(unwrapped) || ts.isFunctionExpression(unwrapped)) {
            capture(unwrapped, null);
          } else if (ts.isObjectLiteralExpression(unwrapped)) {
            for (const property of unwrapped.properties) {
              if (!ts.isPropertyAssignment(property)) continue;
              const value = unwrap(property.initializer) ?? property.initializer;
              if (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) {
                // Duplicate keys, computed keys and later spreads may change
                // effective delivery. This is source syntax only.
                capture(value, propertyName(property.name) ?? null);
              }
            }
          }
        }
      }
      if (expressionText === 'fetch' && node.arguments.length >= 1) {
        const target = templateTarget(node.arguments[0], sourceFile);
        if (target) {
          const url = target.text;
          let method = 'GET';
          const init = node.arguments[1];
          if (init && ts.isObjectLiteralExpression(unwrap(init) ?? init)) {
            const methodProp = (unwrap(init)! as ts.ObjectLiteralExpression).properties.find(property => ts.isPropertyAssignment(property) && property.name.getText(sourceFile) === 'method');
            if (methodProp && ts.isPropertyAssignment(methodProp) && ts.isStringLiteralLike(methodProp.initializer)) method = methodProp.initializer.text.toUpperCase();
          }
          const call = observation({ sourceId: context.source.id, kind: 'http-call', locator: locator(node, ':fetch'), name: `${method} ${url}`, field: 'http', value: { method, url, dynamic: target.dynamic }, layer: 'representation', checkpoint: false });
          observations.push(call);
          if (owner) resolutions.push(resolution({ from: owner.id, to: call.id, kind: 'invokes', strategy: 'syntax', confidence: 1, status: 'resolved', evidence: [`${context.locatorBase}:${lineOf(node)}`], layer: 'representation', checkpoint: false }));
        }
      }
      if (ts.isIdentifier(node.expression)) {
        const state = stateSetters.get(node.expression.text);
        if (state) {
          const write = observation({ sourceId: context.source.id, kind: 'state-write', locator: locator(node, ':state-write'), name: state.state, field: 'state', value: { state: state.state, setter: node.expression.text, expression: node.arguments[0]?.getText(sourceFile) ?? null }, layer: 'representation', checkpoint: false });
          observations.push(write);
          resolutions.push(resolution({ from: state.binding.id, to: write.id, kind: 'writes', strategy: 'syntax', confidence: 1, status: 'resolved', evidence: [`${context.locatorBase}:${lineOf(node)}`], layer: 'representation', checkpoint: false }));
          if (owner) resolutions.push(resolution({ from: owner.id, to: write.id, kind: 'invokes', strategy: 'syntax', confidence: 1, status: 'resolved', evidence: [`${context.locatorBase}:${lineOf(node)}`], layer: 'representation', checkpoint: false }));
        }
      }
      if (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'rpc') {
        const routine = staticString(node.arguments[0]);
        if (routine) {
          const call = observation({ sourceId: context.source.id, kind: 'rpc-call', locator: locator(node, ':rpc'), name: routine, field: 'rpc', value: { routine }, layer: 'representation', checkpoint: false });
          observations.push(call);
          if (owner) resolutions.push(resolution({ from: owner.id, to: call.id, kind: 'invokes', strategy: 'syntax', confidence: 1, status: 'resolved', evidence: [`${context.locatorBase}:${lineOf(node)}`], layer: 'representation', checkpoint: false }));
        }
      }
      if (ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression) && routerBindings.has(node.expression.expression.text) && ['push', 'replace'].includes(node.expression.name.text)) {
        const target = templateTarget(node.arguments[0], sourceFile);
        const navTarget = target?.text ?? node.arguments[0]?.getText(sourceFile) ?? null;
        const nav = observation({ sourceId: context.source.id, kind: 'navigation-call', locator: locator(node, ':navigation'), name: String(navTarget ?? node.expression.getText(sourceFile)), field: 'navigation', value: { operation: `router.${node.expression.name.text}`, target: navTarget, dynamic: target?.dynamic ?? null }, layer: 'representation', checkpoint: false });
        observations.push(nav);
        if (owner) resolutions.push(resolution({ from: owner.id, to: nav.id, kind: 'invokes', strategy: 'syntax', confidence: 1, status: 'resolved', evidence: [`${context.locatorBase}:${lineOf(node)}`], layer: 'representation', checkpoint: false }));
      }
      if ((expressionText.endsWith('.assign') || expressionText.endsWith('.replace')) && /location/.test(expressionText)) {
        const target = node.arguments[0] && ts.isStringLiteralLike(node.arguments[0]) ? node.arguments[0].text : node.arguments[0]?.getText(sourceFile) ?? null;
        const nav = observation({ sourceId: context.source.id, kind: 'navigation-call', locator: locator(node, ':navigation'), name: String(target ?? expressionText), field: 'navigation', value: { operation: expressionText, target }, layer: 'representation', checkpoint: false });
        observations.push(nav);
        if (owner) resolutions.push(resolution({ from: owner.id, to: nav.id, kind: 'invokes', strategy: 'syntax', confidence: 1, status: 'resolved', evidence: [`${context.locatorBase}:${lineOf(node)}`], layer: 'representation', checkpoint: false }));
      }
      if (expressionText.endsWith('.registerTool') && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) {
        const name = node.arguments[0].text;
        const tool = observation({ sourceId: context.source.id, kind: 'mcp-tool', locator: locator(node, ':mcp'), name, field: 'tool', value: name, layer: 'representation', checkpoint: false });
        observations.push(tool);
        // Only the inline callback at this registration site is lexically certain.
        // Identifier callbacks may be parameters, imports, or shadowed locals;
        // a same-named declaration elsewhere in the file is not binding proof.
        const handler = unwrap(node.arguments[2]);
        if (handler && (ts.isArrowFunction(handler) || ts.isFunctionExpression(handler))) {
          // Inline callbacks have a real callable implementation at the registration
          // site. It is a distinct graph node; do not pretend its body is an
          // already-resolved imported or named function.
          const callback = observation({
            id: `symbol:${context.locatorBase}#function:mcp-handler-${lineOf(node)}-${node.getStart(sourceFile)}`,
            sourceId: context.source.id,
            kind: 'function',
            locator: locator(handler),
            name: `${name} handler`,
            field: 'identifier',
            value: { registration: name, inline: true },
            layer: 'structural',
            checkpoint: false,
          });
          observations.push(callback);
          resolutions.push(resolution({ from: tool.id, to: callback.id, kind: 'handled_by', strategy: 'mcp-inline-callback', confidence: 1, status: 'resolved', evidence: [`${context.locatorBase}:${lineOf(node)}`], layer: 'structural', checkpoint: false }));
        } else {
          resolutions.push(resolution({ from: tool.id, to: null, kind: 'handled_by', strategy: 'mcp-registration-unresolved', confidence: null, status: 'unresolved', evidence: [`${context.locatorBase}:${lineOf(node)}`], layer: 'structural', checkpoint: false }));
        }
        const config = node.arguments[1];
        if (config && ts.isObjectLiteralExpression(unwrap(config) ?? config)) flattenObject(tool, unwrap(config)! as ts.ObjectLiteralExpression);
      }
      // A same-named declaration elsewhere in the file does not establish
      // which value this call invokes. The compiler producer binds call sites.
    }

    if (ts.isTryStatement(node)) {
      const owner = functionOwner();
      if (owner) {
        emitCatchReturn(node, owner);
        emitTryReturn(node, owner);
      }
    }

    // Compile condition/effect facts while the file's AST is already available.
    // A callback's body belongs to its OWN callable, not its enclosing creator.
    if (pushedFunction) {
      const owner = functionOwner();
      const body = ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)
        ? node.body
        : ts.isVariableDeclaration(node)
          ? variableFunctionExpression(node.initializer)?.body
          : (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) ? node.body : undefined;
      if (owner && body && ts.isBlock(body)) {
        const facts = buildSourceConditionGraphFacts({
          parsed: sourceFile, sourcePath: context.locatorBase, sourceSha256,
          sourceId: context.source.id, owner, statements: body.statements,
        });
        observations.push(...facts.observations);
        resolutions.push(...facts.resolutions);
        evidence.push(...(facts.evidence ?? []));
      }
    }
    ts.forEachChild(node, visit);
    if (pushedFunction) functionStack.pop();
    if (pushedScope) scopeStack.pop();
  };

  visit(sourceFile);

  const observationsById = new Map(observations.map(item => [item.id, item]));
  for (const argument of pendingCallbackArguments) {
    const callbackPrefix = `symbol:${context.locatorBase}#function:`;
    const callback = [
      argument.registeredHandlerId,
      callbackPrefix + 'callback-' + argument.callbackStart,
      callbackPrefix + 'isolated-callback-' + argument.callbackStart,
    ].filter((id): id is string => typeof id === 'string')
      .map(id => observationsById.get(id)).find(item => item?.kind === 'function');
    if (!callback || callback.id === argument.owner.id) continue;
    const where = `${context.locatorBase}:${argument.callLine}:argument-${argument.argumentIndex}:offset-${argument.callStart}`;
    const proof = evidenceRecord({
      sourceId: context.source.id,
      kind: 'source-callback-argument',
      locator: where,
      field: argument.property ?? `argument-${argument.argumentIndex}`,
      message: 'A literal function expression occurs within this call argument; effective delivery, invocation and runtime effects are not established.',
      value: {
        callerId: argument.owner.id, callbackId: callback.id,
        callOffset: argument.callStart, callbackOffset: argument.callbackStart,
        argumentIndex: argument.argumentIndex, property: argument.property,
        sourceSyntaxOnly: true, effectiveDeliveryProven: false,
        invokedByReceiverProven: false, runtimeObserved: false,
      },
    });
    evidence.push(proof);
    resolutions.push(resolution({
      identity: [context.source.id, 'callback-argument', argument.callStart,
        argument.argumentIndex, argument.property, argument.callbackStart],
      from: argument.owner.id, to: callback.id, kind: 'callback-argument',
      strategy: 'typescript-source-callback-argument', confidence: 1,
      status: 'resolved',
      evidence: [where, `${context.locatorBase}:${argument.callbackLine}:callback-offset-${argument.callbackStart}`],
      evidenceIds: [proof.id], layer: 'structural', checkpoint: false,
    }));
  }

  for (const pending of pendingInlineEvents) {
    const prefix = `symbol:${context.locatorBase}#function:`;
    const callback = [prefix + 'callback-' + pending.offset, prefix + 'isolated-callback-' + pending.offset]
      .map(id => observationsById.get(id)).find(Boolean);
    if (callback) resolutions.push(resolution({ from: pending.point.id, to: callback.id, kind: 'binds_to', strategy: pending.strategy ?? 'dom-event-callback-syntax', confidence: 1, status: 'resolved', evidence: [pending.point.locator, `${context.locatorBase}:${pending.line}`], layer: 'representation', checkpoint: false }));
  }

  for (const pending of pendingHandlers) {
    const targets = symbols.get(pending.handler) ?? [];
    const target = targets.length === 1 ? targets[0] : undefined;
    if (target) {
      resolutions.push(resolution({ from: pending.ui.id, to: target.id, kind: 'handled_by', strategy: 'syntax', confidence: 1, status: 'resolved', evidence: [`${context.locatorBase}:${pending.line}`], layer: 'representation', checkpoint: false }));
      continue;
    }
    const state = stateSetters.get(pending.handler);
    if (targets.length === 0 && state) {
      resolutions.push(resolution({
        from: pending.ui.id,
        to: state.binding.id,
        kind: 'handled_by',
        strategy: 'state-setter',
        confidence: 1,
        status: 'resolved',
        evidence: [`${context.locatorBase}:${pending.line}`],
        layer: 'representation',
        checkpoint: false,
      }));
      continue;
    }
    const owner = pending.ownerId ? symbolsByIdentity.get(pending.ownerId)?.observation : undefined;
    const props = pending.ownerId ? componentPropsByOwner.get(pending.ownerId) : undefined;
    if (targets.length === 0 && owner && props?.has(pending.handler)) {
      const prop = observation({ sourceId: context.source.id, kind: 'component-prop-handler', locator: `${context.locatorBase}:${pending.line}:prop-handler`, name: `${owner.name ?? owner.id}.${pending.handler}`, field: 'component-prop', value: { component: owner.name ?? owner.id, prop: pending.handler }, layer: 'representation', checkpoint: false });
      observations.push(prop);
      resolutions.push(resolution({ from: pending.ui.id, to: prop.id, kind: 'handled_by', strategy: 'component-prop', confidence: 1, status: 'resolved', evidence: [`${context.locatorBase}:${pending.line}`], layer: 'representation', checkpoint: false }));
      continue;
    }
    resolutions.push(resolution({ from: pending.ui.id, to: null, kind: 'handled_by', strategy: targets.length > 1 ? 'ambiguous' : 'unresolved', confidence: null, status: 'unresolved', evidence: [targets.length > 1 ? `handler identifier ${pending.handler} is ambiguous in ${context.locatorBase}:${pending.line}` : `handler identifier ${pending.handler} was not resolved in ${context.locatorBase}:${pending.line}`], layer: 'representation', checkpoint: false }));
  }
  for (const pending of pendingReferences) {
    const targets = symbols.get(pending.targetName) ?? [];
    if (targets.length === 1 && targets[0]!.id !== pending.from.id) resolutions.push(resolution({ from: pending.from.id, to: targets[0]!.id, kind: pending.kind, strategy: 'syntax', confidence: 1, status: 'resolved', evidence: [`${context.locatorBase}:${pending.line}`], layer: 'structural', checkpoint: false }));
  }

  return { observations, resolutions, evidence };
}
