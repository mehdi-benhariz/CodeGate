// Fastify logs the cause and sends only the status and the message.
export const unavailable = (cause: unknown): never => {
  throw Object.assign(new Error('storage unavailable', { cause }), { statusCode: 503 })
}
