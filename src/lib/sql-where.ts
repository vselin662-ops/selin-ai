export type Row = Record<string, unknown>;
export type Predicate = (row: Row, params: unknown[]) => boolean;

type Operand = (row: Row, params: unknown[]) => unknown;

const TOKEN = /\s*('(?:[^']|'')*'|"[^"]*"|<=|>=|!=|<>|=|<|>|\(|\)|,|\?|-?\d+(?:\.\d+)?|[A-Za-z_][A-Za-z0-9_.]*)/y;

function tokenize(source: string): string[] | null {
  const text = source.trim();
  const tokens: string[] = [];
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < text.length) {
    const match = TOKEN.exec(text);
    if (!match) return null;
    tokens.push(match[1]);
  }
  return tokens;
}

function columnValue(row: Row, name: string): unknown {
  const column = name.toLowerCase().split(".").pop() as string;
  if (column === "chat_id" || column === "chatid") {
    return row.chat_id ?? row.chatid ?? row.chatId ?? row.id;
  }
  return row[column];
}

function compare(left: unknown, operator: string, right: unknown): boolean {
  if (left === null || left === undefined || right === null || right === undefined) return false;
  const numeric = typeof left !== "string" || typeof right !== "string";
  const a = numeric ? Number(left) : (left as string);
  const b = numeric ? Number(right) : (right as string);
  if (operator === "=") return numeric ? a === b || String(left) === String(right) : a === b;
  if (operator === "!=" || operator === "<>") return !compare(left, "=", right);
  if (operator === "<") return a < b;
  if (operator === "<=") return a <= b;
  if (operator === ">") return a > b;
  return a >= b;
}

function likePattern(pattern: string): RegExp {
  const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${escaped.replace(/%/g, "[\\s\\S]*").replace(/_/g, "[\\s\\S]")}$`, "i");
}

function parse(tokens: string[]): Predicate {
  let position = 0;
  let placeholder = 0;

  const peek = () => tokens[position]?.toUpperCase();
  const take = () => {
    const token = tokens[position++];
    if (token === undefined) throw new Error("Unexpected end of WHERE");
    return token;
  };
  const expect = (value: string) => {
    if (take().toUpperCase() !== value) throw new Error(`Expected ${value}`);
  };

  const operand = (): Operand => {
    const token = take();
    if (token === "?") {
      const index = placeholder++;
      return (_row, params) => params[index];
    }
    if (token.startsWith("'") || token.startsWith('"')) {
      const literal = token.slice(1, -1).replace(/''/g, "'");
      return () => literal;
    }
    if (/^-?\d/.test(token)) return () => Number(token);
    if (/^lower$/i.test(token) && tokens[position] === "(") {
      expect("(");
      const inner = operand();
      expect(")");
      return (row, params) => {
        const value = inner(row, params);
        return value === null || value === undefined ? value : String(value).toLowerCase();
      };
    }
    if (/^[A-Za-z_]/.test(token)) return (row) => columnValue(row, token);
    throw new Error(`Unsupported operand ${token}`);
  };

  const condition = (): Predicate => {
    if (peek() === "(") {
      take();
      const inner = disjunction();
      expect(")");
      return inner;
    }
    const left = operand();
    const operator = take().toUpperCase();
    if (operator === "IS") {
      const negated = peek() === "NOT";
      if (negated) take();
      expect("NULL");
      return (row, params) => {
        const value = left(row, params);
        return (value === null || value === undefined) !== negated;
      };
    }
    if (operator === "IN") {
      expect("(");
      const options = [operand()];
      while (peek() === ",") {
        take();
        options.push(operand());
      }
      expect(")");
      return (row, params) => options.some((option) => compare(left(row, params), "=", option(row, params)));
    }
    if (operator === "LIKE") {
      const right = operand();
      return (row, params) => {
        const value = left(row, params);
        const pattern = right(row, params);
        return typeof value === "string" && typeof pattern === "string" && likePattern(pattern).test(value);
      };
    }
    if (!["=", "!=", "<>", "<", "<=", ">", ">="].includes(operator)) throw new Error(`Unsupported operator ${operator}`);
    const right = operand();
    return (row, params) => compare(left(row, params), operator, right(row, params));
  };

  const conjunction = (): Predicate => {
    const parts = [condition()];
    while (peek() === "AND") {
      take();
      parts.push(condition());
    }
    return (row, params) => parts.every((part) => part(row, params));
  };

  const disjunction = (): Predicate => {
    const parts = [conjunction()];
    while (peek() === "OR") {
      take();
      parts.push(conjunction());
    }
    return (row, params) => parts.some((part) => part(row, params));
  };

  const root = disjunction();
  if (position !== tokens.length) throw new Error("Trailing tokens in WHERE");
  return root;
}

export function compileWhere(whereClause: string): Predicate {
  const body = whereClause.replace(/\s+(?:GROUP BY|ORDER BY|LIMIT)\s[\s\S]*$/i, "").replace(/;\s*$/, "");
  const tokens = tokenize(body);
  if (!tokens) return () => false;
  try {
    return parse(tokens);
  } catch {
    return () => false;
  }
}
