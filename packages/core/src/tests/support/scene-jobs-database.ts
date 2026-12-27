/**
 * A stand-in for the Postgres table behind agent/jobs.ts, for tests in which the database goes away.
 *
 * It carries out the statements the job store sends: their SET and WHERE parts are evaluated, not
 * recognised by name, so a test reads the outcome from the table, and a statement it does not know
 * fails. NOW() is the test's clock. The database can refuse connections, those of everybody or of one
 * client, leave what it is sent unanswered until it is back (a network that drops packets), run out of
 * disk space, and lose the answer to a statement it carried out.
 */
export type SceneJobRow = Record<string, unknown>;

type Result = { rows: SceneJobRow[]; rowCount: number };

const databaseError = (code: string, message: string): Error => Object.assign(new Error(message), { code });

/** What node-postgres raises when nobody listens on the port. */
export const connectionRefused = (): Error => Object.assign(databaseError("ECONNREFUSED", "connect ECONNREFUSED 127.0.0.1:5432"), { syscall: "connect" });
/** What it raises, without a code, for a statement whose connection breaks. */
export const connectionTerminated = (): Error => new Error("Connection terminated unexpectedly");
/** What a Postgres answers that is still starting. */
export const startingUp = (): Error => databaseError("57P03", "the database system is starting up");

export class SceneJobsDatabase {
  readonly table = new Map<string, SceneJobRow>();
  /** The statements that were refused, and when. */
  readonly refused: Array<{ at: number; sql: string }> = [];
  /** The statements that were carried out, or answered with an error of their own. */
  readonly received: string[] = [];

  private refusal: (() => Error) | undefined;
  private readonly cutOffClients = new Set<string>();
  private swallowing = false;
  private diskFull = false;
  private waiting: Array<() => void> = [];
  private readonly next: Array<{ statement: RegExp; then: () => void }> = [];
  private readonly late: Array<{ statement: RegExp; ms: number }> = [];

  /** Every statement fails with `error` from now on. */
  refuse(error: () => Error = connectionRefused): void {
    this.refusal = error;
  }

  /** Every connection of this client is refused from now on. The others have the database as before. */
  cutOff(client: string): void {
    this.cutOffClients.add(client);
  }

  /** Nothing is refused, and nothing is answered: what is sent arrives when the database is back. */
  swallow(): void {
    this.swallowing = true;
  }

  /** It answers every question, and refuses every change of a row. */
  fillDisk(): void {
    this.diskFull = true;
  }

  /** What was sent into the silence arrives now, bit by bit, in the order in which it was sent. */
  back(): void {
    this.refusal = undefined;
    this.cutOffClients.clear();
    this.swallowing = false;
    this.diskFull = false;
    this.waiting.splice(0).forEach((arrive, i) => { setTimeout(arrive, i * 100); });
  }

  /** Once the next statement like `statement` is carried out, `then` happens before its answer. One that
   *  throws loses the answer. */
  onNext(statement: RegExp, then: () => void): void {
    this.next.push({ statement, then });
  }

  /** The next statement like `statement` arrives `ms` late, after what is sent on other connections meanwhile. */
  delayNext(statement: RegExp, ms: number): void {
    this.late.push({ statement, ms });
  }

  async query(client: string, text: string, values: unknown[] = []): Promise<Result> {
    const sql = text.replace(/\s+/g, " ").trim();
    const late = this.late.findIndex(({ statement }) => statement.test(sql));
    if (late >= 0) {
      const { ms } = this.late.splice(late, 1)[0]!;
      await new Promise((arrive) => { setTimeout(arrive, ms); });
    }
    if (this.swallowing) await new Promise<void>((arrive) => { this.waiting.push(arrive); });
    const refusal = this.refusal ?? (this.cutOffClients.has(client) ? connectionRefused : undefined);
    if (refusal) {
      this.refused.push({ at: Date.now(), sql });
      throw refusal();
    }
    this.received.push(sql);
    if (values.some((value) => typeof value === "string" && value.includes("\u0000"))) {
      throw databaseError("22021", 'invalid byte sequence for encoding "UTF8": 0x00');
    }
    const result = this.run(sql, values);
    const at = this.next.findIndex(({ statement }) => statement.test(sql));
    if (at >= 0) this.next.splice(at, 1)[0]!.then();
    return result;
  }

  private run(sql: string, values: unknown[]): Result {
    if (/^(?:CREATE|ALTER) /.test(sql)) return { rows: [], rowCount: 0 };

    const insert = /^INSERT INTO scene_jobs \( ?(.+?) ?\) VALUES \((.+)\)$/.exec(sql);
    if (insert) {
      const given = listed(insert[2]!);
      const row = Object.fromEntries(listed(insert[1]!).map((column, i) => [column, evaluate(given[i]!, {}, values)]));
      this.change([row], () => { this.table.set(String(row["id"]), row); });
      return { rows: [], rowCount: 1 };
    }

    const claim = /^WITH next_job AS \( SELECT id FROM scene_jobs WHERE (.+?) ORDER BY created_at ASC FOR UPDATE SKIP LOCKED LIMIT 1 \) UPDATE scene_jobs AS jobs SET (.+) FROM next_job WHERE jobs\.id = next_job\.id RETURNING jobs\.\*$/.exec(sql);
    if (claim) {
      const next = this.matching(claim[1]!, values)
        .sort((a, b) => String(a["created_at"]).localeCompare(String(b["created_at"])))
        .slice(0, 1);
      this.set(next, claim[2]!.replaceAll("jobs.", ""), values);
      return { rows: next.map((row) => structuredClone(row)), rowCount: next.length };
    }

    const select = /^SELECT (?:\*|1) FROM scene_jobs WHERE (.+?)(?: LIMIT 1)?$/.exec(sql);
    if (select) {
      const rows = this.matching(select[1]!, values).map((row) => structuredClone(row));
      return { rows, rowCount: rows.length };
    }

    const update = /^UPDATE scene_jobs SET (.+) WHERE (.+)$/.exec(sql);
    if (update) {
      const rows = this.matching(update[2]!, values);
      this.set(rows, update[1]!, values);
      return { rows: [], rowCount: rows.length };
    }

    const removal = /^DELETE FROM scene_jobs WHERE (.+)$/.exec(sql);
    if (removal) {
      const rows = this.matching(removal[1]!, values);
      this.change(rows, (row) => { this.table.delete(String(row["id"])); });
      return { rows: [], rowCount: rows.length };
    }
    throw new Error(`SceneJobsDatabase does not know this statement: ${sql}`);
  }

  private matching(where: string, values: unknown[]): SceneJobRow[] {
    return [...this.table.values()].filter((row) => where.split(" AND ").every((condition) => holds(condition, row, values)));
  }

  private set(rows: SceneJobRow[], assignments: string, values: unknown[]): void {
    this.change(rows, (row) => {
      // Every value is taken from the row as it was, as in Postgres.
      const set = listed(assignments).map((assignment) => {
        const [, column, expression] = /^(\w+) = (.+)$/.exec(assignment)!;
        return [column!, evaluate(expression!, row, values)] as const;
      });
      Object.assign(row, Object.fromEntries(set));
    });
  }

  private change(rows: SceneJobRow[], change: (row: SceneJobRow) => void): void {
    if (this.diskFull && rows.length > 0) {
      throw databaseError("53100", 'could not extend file "base/5/16385": No space left on device');
    }
    rows.forEach(change);
  }
}

/** The items of a list, split at the commas that stand outside of parentheses. */
function listed(text: string): string[] {
  const items = [""];
  let depth = 0;
  for (const char of text) {
    if (char === "(") depth += 1;
    if (char === ")") depth -= 1;
    if (char === "," && depth === 0) items.push("");
    else items[items.length - 1] += char;
  }
  return items.map((item) => item.trim());
}

function evaluate(expression: string, row: SceneJobRow, values: unknown[]): unknown {
  const joined = /^(.+) \|\| (.+)$/.exec(expression);
  if (joined) {
    return { ...evaluate(joined[1]!, row, values) as object, ...evaluate(joined[2]!, row, values) as object };
  }
  const object = /^jsonb_build_object\('(\w+)', (.+)\)$/.exec(expression);
  if (object) return { [object[1]!]: evaluate(object[2]!, row, values) };
  const sum = /^(.+) ([+-]) (\S+)$/.exec(expression);
  if (sum) {
    const [left, right] = [evaluate(sum[1]!, row, values), evaluate(sum[3]!, row, values)];
    return left === null || right === null ? null : Number(left) + (sum[2] === "+" ? 1 : -1) * Number(right);
  }
  const coalesced = /^COALESCE\((.+), (.+)\)$/.exec(expression);
  if (coalesced) return evaluate(coalesced[1]!, row, values) ?? evaluate(coalesced[2]!, row, values);
  const field = /^\((\w+)->>'(\w+)'\)::numeric$/.exec(expression);
  if (field) {
    const value = (row[field[1]!] as Record<string, unknown>)[field[2]!] ?? null;
    return value === null ? null : Number(value);
  }
  if (/^\d+$/.test(expression)) return Number(expression);
  if (/^[a-z_]+$/.test(expression)) return row[expression];
  const parameter = /^\$(\d+)(::jsonb)?(?:::\w+(?:\[\])?)?$/.exec(expression);
  if (parameter) {
    const value = values[Number(parameter[1]) - 1];
    return parameter[2] && typeof value === "string" ? JSON.parse(value) as unknown : value;
  }
  const literal = /^'([^']*)'(::jsonb)?$/.exec(expression);
  if (literal) return literal[2] ? JSON.parse(literal[1]!) as unknown : literal[1];
  if (expression === "NOW()") return new Date();
  if (expression === "NULL") return null;
  throw new Error(`SceneJobsDatabase does not know this value: ${expression}`);
}

function holds(condition: string, row: SceneJobRow, values: unknown[]): boolean {
  const oneOfThese = /^\((.+ OR .+)\)$/.exec(condition);
  if (oneOfThese) return oneOfThese[1]!.split(" OR ").some((each) => holds(each, row, values));
  const [, subject, test] = /^(\S+) (.+)$/.exec(condition)!;
  const value = evaluate(subject!, row, values);
  if (test === "IS NULL") return value === null || value === undefined;
  if (test === "IS NOT NULL") return value !== null && value !== undefined;
  const older = /^< NOW\(\) - \((\$\d+) \* INTERVAL '1 second'\)$/.exec(test!);
  if (older) {
    if (value === null || value === undefined) return false;
    return new Date(value as string | Date).getTime() < Date.now() - Number(evaluate(older[1]!, row, values)) * 1000;
  }
  const oneOf = /^IN \((.+)\)$/.exec(test!);
  if (oneOf) return listed(oneOf[1]!).some((item) => evaluate(item, row, values) === value);
  const noneOf = /^<> ALL\((.+)\)$/.exec(test!);
  if (noneOf) return !(evaluate(noneOf[1]!, row, values) as unknown[]).includes(value);
  const equal = /^= (.+)$/.exec(test!);
  if (equal) return evaluate(equal[1]!, row, values) === value;
  throw new Error(`SceneJobsDatabase does not know this condition: ${condition}`);
}
