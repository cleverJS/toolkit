export function callAfterEnd(): Error {
  return new Error('This transaction has ended, so this call was not sent')
}

export function callBesideStream(): Error {
  return streamOpenError('A stream of this transaction is still open, so this call was not sent. Read the stream to its end or stop it first')
}

export function streamBesideNested(): Error {
  return streamOpenError('A nested transaction is still open, so the stream was not started. Wait for its end first')
}

export function callBesideBulkInsert(): Error {
  const advice = 'Read what its source needs before the insert, or await the insert first'
  const message = `A bulkInsert() of this transaction is still running, so this call was not sent. ${advice}`
  return Object.assign(new Error(message), { code: 'ERR_BULK_INSERT_OPEN' })
}

function streamOpenError(message: string): Error {
  return Object.assign(new Error(message), { code: 'ERR_STREAM_OPEN' })
}
