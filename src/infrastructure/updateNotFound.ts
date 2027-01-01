export function updateNotFound(message = 'Entity to update not found'): Error {
  return Object.assign(new Error(message), { code: 'ERR_UPDATE_NOT_FOUND' })
}
