/**
 * The right panel's `current:` line: the model AND the reasoning effort in force (#319).
 *
 * The effort is part of the request as much as the model is — the same model at `high` and at `max` answers
 * differently — so naming only the model describes half of what the agent is running with.
 *
 * An unset effort (or the empty string a session starts with) adds nothing: `( )` is not a value.
 */
export function currentModelLabel(model: string | undefined, effort?: string): string {
  const name = String(model ?? "");
  const e = String(effort ?? "").trim();
  return e ? `${name} (${e})` : name;
}
