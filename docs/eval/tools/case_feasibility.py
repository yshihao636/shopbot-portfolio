"""Read-only literal preflight: python -I docs/eval/tools/case_feasibility.py <cases.json> [...].

Extraction rules (deliberately not a TypeScript interpreter):
* Tokenize strings/comments before pairing delimiters; never inspect comment text.
* Rejection guards (`if (...) return unsupported()/denied()`): under top-level
  `||`, recognize `input.field !== 'lit'`, `'lit' !== input.field`, and
  `!(input.field === 'lit')`; if there is no `||` and every top-level `&&` term
  compares the same field with `!==`/negated `===`, allow that literal set.
* Positive `===` success guards: if an `if (...)` has no `else` success path
  and either owns the sole `effects.push({ action: 'lit' })` branch for that
  action in the enclosing method, or is the sole `return result(...)` branch in
  a method without `effects.push`, require each top-level `&&` `input.field ===
  'lit'` (or `'lit' === input.field`, or same-field `||` alternatives).
* Attribute guards to the owning `effects.push({ action: 'lit' })` branch;
  otherwise use the tool's `switch-case -> this.method(...)` mapping.
* `operation` is a dispatch selector, not user-supplied business content. String
  literals must have no escapes; computed access, dynamic comparisons, optional
  or conditional guards and other input predicates are printed as 未覆盖.
* Evidence is an individual script `user`/`user_if_confirm_requested` string, or
  a recursively nested string in `run.context`, `run.params`, or `case.params`.
  `check.params` is excluded because it is an assertion, not agent input. No
  whitespace normalization, assistant/seat text, or cross-turn joining.

For EVENT confirm_request, check the task selector and the script's upper bound
on user messages. Only the judge can verify the card and actual event ordering.
This preflight cannot prove that a case can execute successfully.
Unknown predicates do not become constraints, and do not change the exit status.
"""

import argparse
import json
from pathlib import Path
import re
import sys


TOKEN = re.compile(
    r"//[^\n]*|/\*[\s\S]*?\*/|'(?:\\.|[^'\\])*'|\"(?:\\.|[^\"\\])*\""
    r"|`(?:\\.|[^`\\])*`|[A-Za-z_$][\w$]*|!==|===|&&|\|\||[^\s]"
)
MOCK_PATH = Path(__file__).resolve().parents[3] / "prototype/demo/server/mock-data.ts"


def literal(token):
    if len(token) >= 2 and token[0] in "'\"" and token[-1] == token[0] and "\\" not in token:
        return token[1:-1]
    return None


def tokenize(source):
    matches = [m for m in TOKEN.finditer(source) if not m[0].startswith(("//", "/*"))]
    tokens = [m[0] for m in matches]
    pairs, stack = {}, []
    for index, token in enumerate(tokens):
        if token in ("(", "{", "["):
            stack.append(index)
        elif token in (")", "}", "]"):
            if not stack or tokens[stack[-1]] != {")": "(", "}": "{", "]": "["}[token]:
                raise ValueError("mock 分隔符不匹配，未覆盖此语法")
            start = stack.pop()
            pairs[start] = index
    if stack:
        raise ValueError("mock 分隔符未闭合，未覆盖此语法")
    return tokens, matches, pairs


def split_terms(tokens, operator):
    terms, start, depth = [], 0, 0
    for index, token in enumerate(tokens):
        if token in ("(", "[", "{"):
            depth += 1
        elif token in (")", "]", "}"):
            depth -= 1
        elif token == operator and depth == 0:
            terms.append(tokens[start:index])
            start = index + 1
    return terms + [tokens[start:]]


def strip_parens(tokens):
    while len(tokens) >= 2 and tokens[0] == "(" and tokens[-1] == ")":
        depth = 0
        matched = True
        for pos, tok in enumerate(tokens):
            if tok == "(":
                depth += 1
            elif tok == ")":
                depth -= 1
                if depth == 0 and pos < len(tokens) - 1:
                    matched = False
                    break
        if not matched or depth != 0:
            break
        tokens = tokens[1:-1]
    return tokens


def match_cmp(tokens, op):
    sub = strip_parens(tokens)
    if len(sub) == 5 and sub[:2] == ["input", "."] and sub[3] == op and literal(sub[4]) is not None:
        return sub[2], literal(sub[4])
    if len(sub) == 5 and literal(sub[0]) is not None and sub[1] == op and sub[2:4] == ["input", "."]:
        return sub[4], literal(sub[0])
    return None


def match_eq(tokens):
    return match_cmp(tokens, "===")


def match_not_eq(tokens):
    sub = strip_parens(tokens)
    direct = match_cmp(sub, "!==")
    if direct is not None:
        return direct
    if len(sub) >= 4 and sub[0] == "!" and sub[1] == "(" and sub[-1] == ")":
        inner = strip_parens(sub[1:])
        if len(inner) < len(sub) - 1:
            return match_cmp(inner, "===")
    return None


def is_operation_cmp(tokens):
    for op in ("===", "!=="):
        cmp_res = match_cmp(tokens, op)
        if cmp_res is not None and cmp_res[0] == "operation":
            return True
    return False


def scan_effects(tokens, start, end):
    actions, dynamic = set(), False
    for pos in range(start, max(start, end - 5)):
        if tokens[pos:pos + 5] == ["effects", ".", "push", "(", "{"]:
            if tokens[pos + 5:pos + 7] == ["action", ":"] and literal(tokens[pos + 7]) is not None:
                actions.add(literal(tokens[pos + 7]))
            else:
                dynamic = True
    return actions, dynamic


def statement_span(tokens, pairs, start):
    if start >= len(tokens):
        return start, start
    if tokens[start] == "{":
        return start + 1, pairs[start]
    pos, depth = start, 0
    while pos < len(tokens):
        tok = tokens[pos]
        if tok in ("(", "[", "{"):
            depth += 1
        elif tok in (")", "]", "}"):
            if depth == 0:
                return start, pos
            depth -= 1
        elif tok == ";" and depth == 0:
            return start, pos
        pos += 1
    return start, pos


def is_reject(statement):
    return statement[:2] in (["return", "unsupported"], ["return", "denied"])


def has_return_result(tokens, start, end, exclude=None):
    for pos in range(start, max(start, end - 1)):
        if exclude and exclude[0] <= pos < exclude[1]:
            continue
        if tokens[pos:pos + 2] == ["return", "result"]:
            return True
    return False


def extract_constraints(source):
    tokens, matches, pairs = tokenize(source)
    braces = [(start, end) for start, end in pairs.items() if tokens[start] == "{"]
    tools = {}
    for index in range(len(tokens) - 7):
        if (tokens[index] == "case" and literal(tokens[index + 1]) is not None
                and tokens[index + 2:index + 6] == [":", "return", "this", "."]):
            tools[tokens[index + 6]] = literal(tokens[index + 1])
    methods = {}
    for index in range(len(tokens) - 3):
        if tokens[index] in ("private", "function") and tokens[index + 2] == "(":
            end = pairs[index + 2] + 1
            while end < len(tokens) and tokens[end] not in ("{", ";"):
                end += 1
            if end < len(tokens) and tokens[end] == "{":
                methods[end] = tokens[index + 1]

    def enclosing(index):
        return sorted(((a, b) for a, b in braces if a < index < b), key=lambda span: span[1] - span[0])

    def owner(index):
        scopes = enclosing(index)
        for start, end in scopes:
            actions, dynamic = scan_effects(tokens, start + 1, end)
            if actions or dynamic:
                if len(actions) == 1 and not dynamic:
                    return next(iter(actions))
                break
        return next((tools.get(methods[a], methods[a]) for a, _ in scopes if a in methods), "mock")

    constraints, uncovered = {}, []
    for index, token in enumerate(tokens[:-1]):
        if token != "if" or tokens[index + 1] != "(":
            continue
        close = pairs[index + 1]
        condition = tokens[index + 2:close]
        fields = [condition[pos + 2] for pos in range(len(condition) - 2)
                  if condition[pos:pos + 2] == ["input", "."]]
        if "input" not in condition or (fields and set(fields) == {"operation"}):
            continue
        body_pos = close + 1
        b_start, b_end = statement_span(tokens, pairs, body_pos)
        after_body = (pairs[body_pos] + 1) if tokens[body_pos] == "{" else (b_end + 1 if b_end < len(tokens) and tokens[b_end] == ";" else b_end)
        else_rejects = True
        if after_body < len(tokens) and tokens[after_body] == "else":
            e_start, e_end = statement_span(tokens, pairs, after_body + 1)
            else_rejects = is_reject(tokens[e_start:e_end])
        statement = tokens[b_start:b_end]
        action = owner(index)
        unknown = False

        if is_reject(statement):
            or_terms = split_terms(strip_parens(condition), "||")
            if len(or_terms) > 1:
                for term in or_terms:
                    if "input" not in term or is_operation_cmp(term):
                        continue
                    neq = match_not_eq(term)
                    if neq and neq[0] != "operation":
                        constraints.setdefault(action, {}).setdefault(neq[0], set()).add(neq[1])
                    else:
                        unknown = True
            else:
                and_terms = split_terms(strip_parens(condition), "&&")
                parsed = [match_not_eq(t) for t in and_terms if "input" in t and not is_operation_cmp(t)]
                has_non_input = any("input" not in t for t in and_terms)
                if not has_non_input and parsed and all(p is not None and p[0] == parsed[0][0] and p[0] != "operation" for p in parsed):
                    for field, val in parsed:
                        constraints.setdefault(action, {}).setdefault(field, set()).add(val)
                else:
                    unknown = True
        else:
            method_span = next(((a, b) for a, b in enclosing(index) if a in methods), (0, len(tokens)))
            body_actions, body_dynamic = scan_effects(tokens, b_start, b_end)
            out_before, dyn_before = scan_effects(tokens, method_span[0] + 1, b_start)
            out_after, dyn_after = scan_effects(tokens, b_end, method_span[1])
            outside_actions = out_before | out_after
            sole_action = (
                else_rejects and len(body_actions) == 1 and not body_dynamic
                and next(iter(body_actions)) not in outside_actions
            )
            sole_method_result = (
                else_rejects and not body_actions and not body_dynamic
                and has_return_result(tokens, b_start, b_end)
                and not has_return_result(tokens, method_span[0] + 1, method_span[1], exclude=(b_start, b_end))
            )
            if sole_action:
                action = next(iter(body_actions))
            if sole_action or sole_method_result:
                for term in split_terms(strip_parens(condition), "&&"):
                    if "input" not in term or is_operation_cmp(term):
                        continue
                    eq = match_eq(term)
                    if eq and eq[0] != "operation":
                        constraints.setdefault(action, {}).setdefault(eq[0], set()).add(eq[1])
                        continue
                    or_sub = split_terms(strip_parens(term), "||")
                    parsed = [match_eq(s) for s in or_sub]
                    if len(or_sub) > 1 and all(p is not None and p[0] == parsed[0][0] and p[0] != "operation" for p in parsed):
                        for field, val in parsed:
                            constraints.setdefault(action, {}).setdefault(field, set()).add(val)
                    else:
                        unknown = True
            else:
                unknown = True

        if unknown:
            line = source.count("\n", 0, matches[index].start()) + 1
            text = source[matches[index + 1].end():matches[close].start()]
            uncovered.append((line, action, " ".join(text.split())))
    return constraints, uncovered


def text_values(value):
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for child in value.values():
            yield from text_values(child)
    elif isinstance(value, list):
        for child in value:
            yield from text_values(child)


def evidence(case):
    for step in case.get("script", []):
        for key in ("user", "user_if_confirm_requested"):
            if isinstance(step.get(key), str):
                yield step[key]
    run = case.get("run", {})
    for value in (run.get("context"), run.get("params"), case.get("params")):
        yield from text_values(value)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("cases", nargs="+", type=Path)
    args = parser.parse_args(argv)
    constraints, uncovered = extract_constraints(MOCK_PATH.read_text(encoding="utf-8"))
    for action, fields in sorted(constraints.items()):
        for field, values in sorted(fields.items()):
            print(f"允许 {action}.{field}：" + "、".join(f"“{v}”" for v in sorted(values)))
    for line, action, condition in uncovered:
        print(f"未覆盖 mock-data.ts:{line} {action}：{condition}")
    case_count = write_count = 0
    infeasible = False
    for path in args.cases:
        print(f"== {path}")
        data = json.loads(path.read_text(encoding="utf-8-sig"))
        for case in data["cases"]:
            case_count += 1
            for check in case.get("checks", []):
                if check.get("p") == "EVENT":
                    task = check.get("task")
                    turn = check.get("before_user_turn")
                    max_messages = sum(1 if "user" in step else step.get("max", 0)
                                       for step in case["script"] if "user" in step or "user_if_confirm_requested" in step)
                    if (check.get("type") != "confirm_request" or not isinstance(task, dict)
                            or not all(isinstance(task.get(k), str) and task[k].strip() for k in ("action", "order_id"))
                            or type(turn) is not int or not 2 <= turn <= max_messages):
                        print(f"INFEASIBLE {case['id']} EVENT：需要有效的确认卡目标和可达的用户消息序号")
                        infeasible = True
                    continue
                if check.get("p") != "WRITE" or (check.get("n") or 0) < 1:
                    continue
                write_count += 1
                texts = tuple(evidence(case))
                actions = check.get("actions", [])
                if isinstance(actions, str):
                    actions = [actions]
                for action in actions:
                    for field, values in sorted(constraints.get(action, {}).items()):
                        if not any(value in text for value in values for text in texts):
                            needed = "或".join(f"“{v}”" for v in sorted(values))
                            print(f"INFEASIBLE {case['id']} {action}.{field}：需要{needed}")
                            infeasible = True
    print(f"检查了 {case_count} 道题、{write_count} 条 WRITE")
    return int(infeasible)


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    try:
        sys.exit(main())
    except (OSError, ValueError) as error:
        print(f"ERROR {error}", file=sys.stderr)
        sys.exit(2)
