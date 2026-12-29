import { contracts } from './lab-text-contracts.mjs';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ts = createRequire(new URL('../plugins/pubg/package.json', import.meta.url))('typescript');
const input = /^(?:text|body|message|utterance|query|prompt|input|userText|userMessage|rawText|requestText|messageText|lastMessage|content|question|userInput|rawMessage|userQuery|requestBody)$/i;

export function inspect(file, code) {
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
  const errors = [];
  const scopes = [new Map()];
  function isText(node) {
    if (!node) return false;
    if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) return input.test(node.argumentExpression.text);
    if (ts.isIdentifier(node)) {
      for (const scope of scopes.toReversed()) if (scope.has(node.text)) return scope.get(node.text);
      return input.test(node.text);
    }
    if (ts.isBinaryExpression(node) && ['??', '||', '+'].includes(node.operatorToken.getText(source)))
      return isText(node.left) || isText(node.right);
    if (ts.isPropertyAccessExpression(node)) return input.test(node.name.text);
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)) return isText(node.expression);
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && /^(canonical|normalizeToken|String)$/.test(node.expression.text))
      return isText(node.arguments[0]);
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression))
      return /^(trim|toLowerCase|toUpperCase|normalize|replace|replaceAll|slice)$/.test(node.expression.name.text) && isText(node.expression.expression);
    return false;
  }
  // Include named regex definitions so changing only a constant is visible.
  const definitions = new Map();
  function collect(node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer &&
        (ts.isRegularExpressionLiteral(node.initializer) || ts.isNewExpression(node.initializer) &&
          node.initializer.expression.getText(source) === 'RegExp')) {
      const key = node.name.text;
      definitions.set(key, [...(definitions.get(key) ?? []), node.initializer.getText(source)]);
    }
    ts.forEachChild(node, collect);
  }
  collect(source);
  function finding(node) {
    const fn = ts.findAncestor(node, x => ts.isFunctionLike(x) && x.name);
    const scope = fn?.name.getText(source) ?? '<module>';
    const receiver = ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.expression;
    const pattern = receiver && ts.isIdentifier(receiver) ? definitions.get(receiver.text) : undefined;
    return { file, scope, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
      expression: node.getText(source), ...(pattern ? { pattern } : {}) };
  }
  function visit(n) {
    const nested = ts.isFunctionLike(n) || ts.isBlock(n);
    if (nested) scopes.push(new Map());
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name))
      scopes.at(-1).set(n.name.text, input.test(n.name.text) || isText(n.initializer));
    if (ts.isParameter(n) && ts.isIdentifier(n.name))
      scopes.at(-1).set(n.name.text, input.test(n.name.text));
    let suspect = false;
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      const { name, expression } = n.expression;
      const arg = n.arguments[0];
      suspect = (/^(test|exec|has|get|includes|indexOf)$/.test(name.text) && isText(arg)) ||
        (/^(includes|indexOf|startsWith|endsWith|match|matchAll|search)$/.test(name.text) && isText(expression));
    }
    if (ts.isBinaryExpression(n) && ['===','!==','==','!='].includes(n.operatorToken.getText(source)))
      suspect = [[n.left,n.right],[n.right,n.left]].some(([a,b]) => isText(a) && ts.isStringLiteralLike(b) && b.text.trim());
    if (ts.isSwitchStatement(n)) suspect = isText(n.expression);
    if (ts.isElementAccessExpression(n) && isText(n.argumentExpression)) suspect = true;
    if (suspect) errors.push(finding(n));
    ts.forEachChild(n, visit);
    if (nested) scopes.pop();
  }
  visit(source);
  return errors;
}

// Match a reviewed operation only in its original function. Reject both
// extra copies and missing checks (including removed privacy guards).
export function compare(findings, rules) {
  const remaining = rules.flatMap(({ file, scope, checks, purpose, audit }) => {
    if (!file || !scope || !purpose?.trim() || !audit || !checks?.length) throw Error('Incomplete Lab text contract');
    return checks.map(check => ({ file, scope, check, audit }));
  });
  const errors = [];
  for (const { file, line, scope, expression, pattern = [] } of findings) {
    const actual = [expression, ...pattern];
    const i = remaining.findIndex(rule => rule.file === file && rule.scope === scope &&
      rule.check.length === actual.length && rule.check.every((part, j) => part === actual[j]));
    if (i < 0) errors.push(file + ':' + line + ' ' + scope + ' ' + expression);
    else remaining.splice(i, 1);
  }
  for (const { file, scope, audit } of remaining)
    errors.push('Missing reviewed check #' + audit + ' in ' + file + ' ' + scope);
  return errors;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const files = execFileSync('git', ['ls-files', '-z', 'plugins/amadeus/src', 'plugins/pubg/src'], { encoding: 'utf8' })
    .split('\0').filter(file => /\.[cm]?[jt]sx?$/.test(file));
  if (!files.length) throw Error('No Lab sources found');
  const findings = files.flatMap(file => inspect(file, readFileSync(file, 'utf8')));
  const errors = compare(findings, contracts);
  if (errors.length) {
    console.error('Lab: delegate language decisions to the model. Use structured evidence for program checks.');
    console.error(errors.join('\n'));
    process.exitCode = 1;
  } else console.log('Lab semantic checks passed for', files.length, 'files');
}
