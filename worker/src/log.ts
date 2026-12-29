// One-line JSON operational events (Workers Logs / container stdout). Callers
// pass only codes, counts, sources and ids: never addresses, subjects, bodies,
// codes, tokens or upstream error text, which may carry credentials or mail.
export type LogEvent = 'mail.receive' | 'source.refresh' | 'cleanup' | 'code.poll';
export function log(event: LogEvent, fields: Record<string, string | number | boolean | null | undefined>) {
  console.log(JSON.stringify({ event, at: new Date().toISOString(), ...fields }));
}
