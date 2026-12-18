// The link of a notification to its place on the platform, which every chat
// message carries. Only a space page of the configured HTTPS origin is
// accepted, so a message never links anywhere else.
export const notificationLinkOf = (path, platformUrl) => {
  const base = new URL(platformUrl);
  if (
    base.protocol !== 'https:' ||
    base.username ||
    base.password ||
    base.pathname !== '/' ||
    base.search ||
    base.hash ||
    typeof path !== 'string' ||
    !path.startsWith('/space/') ||
    /[\\\p{Cc}]/u.test(path)
  )
    throw new TypeError('A platform HTTPS origin and space notification path are required');
  const url = new URL(path, base);
  if (url.origin !== base.origin || !url.pathname.startsWith('/space/'))
    throw new TypeError('A notification must link to a space on the platform');
  return url;
};
