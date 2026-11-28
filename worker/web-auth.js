const destinations = new Set(['/#jobs', '/#sources', '/#automation', '/#tracker', '/#profile']);

export function authReturnTo(value) {
  return destinations.has(value) ? value : '/#jobs';
}
