import { createLogger } from '@pkcprotocol/pkc-logger'

// All board managers and RPC clients in the process share this root. File
// capture is a listener, so there is no need to buffer a copy per board.
export const daemonLogger = createLogger({ buffer: { maxBytes: 0 } })
