// An instance is a canonical HTTPS authority, never a URL or repository path.
export const validGitInstance = (host, publicHost) => {
  if (typeof host !== 'string' || !/^[a-z0-9.-]+(?::[1-9]\d{0,4})?$/.test(host)) return false;
  const [hostname, port] = host.split(':');
  return (
    hostname !== publicHost &&
    hostname !== 'public' &&
    hostname.length <= 253 &&
    (!port || (Number(port) <= 65535 && Number(port) !== 443)) &&
    hostname.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
  );
};
