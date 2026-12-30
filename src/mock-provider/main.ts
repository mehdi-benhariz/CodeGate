import { randomUUID } from 'node:crypto'
import Fastify from 'fastify'

type MessagesRequest = { model: string; stream?: boolean }

const reply = 'Mock reply from CodeGate.'
const inputUsage = { input_tokens: 100, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200 }
const output_tokens = 50

const app = Fastify({ bodyLimit: 32 * 1024 * 1024 })

app.get('/healthz', async () => ({ ok: true }))
app.post('/v1/messages/count_tokens', async () => ({ input_tokens: 100 }))

app.post<{ Body: MessagesRequest }>('/v1/messages', async (request, response) => {
  const message = {
    id: `msg_mock_${randomUUID()}`,
    type: 'message',
    role: 'assistant',
    model: request.body.model,
    stop_sequence: null,
  }
  if (!request.body.stream) {
    return {
      ...message,
      content: [{ type: 'text', text: reply }],
      stop_reason: 'end_turn',
      usage: { ...inputUsage, output_tokens },
    }
  }

  const events = [
    { type: 'message_start', message: { ...message, content: [], stop_reason: null, usage: { ...inputUsage, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: reply } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens } },
    { type: 'message_stop' },
  ]
  return response
    .type('text/event-stream')
    .send(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''))
})

process.once('SIGTERM', () => void app.close())
await app.listen({ host: '0.0.0.0', port: 8081 })
