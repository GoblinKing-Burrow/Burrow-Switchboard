// Keep the receiver: Core owns span parenting, timing and failure recording.
// Pass only a fixed phase and callback; operation inputs/results are never attributes.
export function observe(context, phase, asyncFn) {
  return typeof context.telemetry?.observe === 'function'
    ? context.telemetry.observe(phase, asyncFn)
    : asyncFn();
}
