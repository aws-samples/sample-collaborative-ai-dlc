// Follows a tool family's publisher releases. A family's release feed names
// where its publisher lists releases, how to read a version from a release
// tag, and how to build the download and checksum URLs for it. A check reads
// the feed, takes the newest published version on each line (a major, or a
// major.minor), picks the newest release on that line (never a new major),
// and drafts it as a copy of that version's definition with the new
// version, download and publisher checksum.
import dns from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { normalizeToolVersionDefinition, toolArchitecture } from './tool-catalog.js';

export const RELEASE_FEED_TYPES = ['github-tags', 'gitlab-releases', 'json', 'html-index'];
export const RELEASE_TRACKS = ['patch', 'minor'];
const VERSION_PARTS = ['major', 'minor', 'patch', 'build'];
const TEMPLATE_TOKENS = new Set([
  ...VERSION_PARTS,
  'tag',
  'tagEncoded',
  'version',
  'arch',
  'url',
  'fileName',
]);
const TOKEN = /\{([A-Za-z]+)\}/g;
const GITHUB_REPOSITORY = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const GITLAB_PROJECT = /^[A-Za-z0-9_.-]{1,100}(?:\/[A-Za-z0-9_.-]{1,100}){1,5}$/;
const JSON_PATH = /^(?:[A-Za-z0-9_-]{1,64}(?:\.[A-Za-z0-9_-]{1,64}){0,7})?$/;
const ARCH_NAME = /^[A-Za-z0-9._-]{1,32}$/;
const MAX_TAG_LENGTH = 128;
const MAX_FEED_BYTES = 4 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 10_000;

const invalid = (issues) =>
  Object.assign(new Error('Invalid release feed'), { statusCode: 400, issues });

const compiles = (pattern) => {
  try {
    RegExp(pattern);
    return true;
  } catch {
    return false;
  }
};

const text = (value, max) => {
  const result = String(value ?? '').trim();
  return result.length <= max ? result : null;
};

const templateIssues = (template, path, issues, { required = true } = {}) => {
  if (!template) {
    if (required) issues.push({ path, message: `${path} is required` });
    return;
  }
  for (const [, token] of template.matchAll(TOKEN)) {
    if (!TEMPLATE_TOKENS.has(token))
      issues.push({ path, message: `unknown placeholder {${token}}` });
  }
};

const isHttpsUrl = (value) => {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.hash;
  } catch {
    return false;
  }
};

// Validates and normalises a release feed. null (or no input) removes it.
export const normalizeReleaseFeed = (input) => {
  if (input === null || input === undefined || input === false) return null;
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw invalid([{ path: 'releaseFeed', message: 'release feed must be an object' }]);
  }
  const issues = [];
  const type = String(input.source?.type ?? '');
  if (!RELEASE_FEED_TYPES.includes(type)) {
    issues.push({
      path: 'source.type',
      message: `type must be one of ${RELEASE_FEED_TYPES.join(', ')}`,
    });
  }
  const source = { type };
  if (type === 'github-tags' || type === 'gitlab-releases') {
    source.repository = text(input.source?.repository, 300) ?? '';
    const pattern = type === 'github-tags' ? GITHUB_REPOSITORY : GITLAB_PROJECT;
    if (!pattern.test(source.repository)) {
      issues.push({
        path: 'source.repository',
        message: 'repository must be a project path such as owner/name',
      });
    }
    if (type === 'gitlab-releases' && input.source?.url) {
      source.url = text(input.source.url, 300) ?? '';
      if (!isHttpsUrl(source.url))
        issues.push({ path: 'source.url', message: 'GitLab URL must be HTTPS' });
    }
  }
  if (type === 'json' || type === 'html-index') {
    source.url = text(input.source?.url, 2048) ?? '';
    if (!isHttpsUrl(source.url))
      issues.push({ path: 'source.url', message: 'feed URL must be HTTPS' });
  }
  if (type === 'json') {
    source.path = text(input.source?.path, 300) ?? '';
    source.field = text(input.source?.field, 64) ?? '';
    if (!JSON_PATH.test(source.path))
      issues.push({ path: 'source.path', message: 'path must be dot-separated names' });
    if (source.field && !/^[A-Za-z0-9_-]{1,64}$/.test(source.field)) {
      issues.push({ path: 'source.field', message: 'field must be a property name' });
    }
  }

  const tagPattern = text(input.tagPattern, 300);
  if (!tagPattern) {
    issues.push({
      path: 'tagPattern',
      message: 'tag pattern is required (at most 300 characters)',
    });
  } else if (!compiles(tagPattern)) {
    issues.push({ path: 'tagPattern', message: 'tag pattern must be a valid regular expression' });
  } else {
    const names = [...tagPattern.matchAll(/\(\?<([A-Za-z]+)>/g)].map((match) => match[1]);
    if (!names.some((name) => VERSION_PARTS.includes(name))) {
      issues.push({
        path: 'tagPattern',
        message: 'tag pattern needs a named group: major, minor, patch or build',
      });
    }
    const unknown = names.filter((name) => !VERSION_PARTS.includes(name));
    if (unknown.length) {
      issues.push({ path: 'tagPattern', message: `unknown named groups: ${unknown.join(', ')}` });
    }
  }

  const track = String(input.track ?? 'patch');
  if (!RELEASE_TRACKS.includes(track))
    issues.push({ path: 'track', message: 'track must be patch or minor' });

  const versionTemplate = text(input.versionTemplate ?? '{major}.{minor}.{patch}', 200);
  templateIssues(versionTemplate, 'versionTemplate', issues);
  const urlTemplate = text(input.urlTemplate, 2048);
  templateIssues(urlTemplate, 'urlTemplate', issues);
  const expectedTemplate = text(input.expectedTemplate, 256) ?? '';
  templateIssues(expectedTemplate, 'expectedTemplate', issues, { required: false });

  const algorithm = String(input.checksum?.algorithm ?? 'sha256');
  if (!['sha256', 'sha512'].includes(algorithm)) {
    issues.push({ path: 'checksum.algorithm', message: 'checksum must be sha256 or sha512' });
  }
  const checksumTemplate = text(input.checksum?.urlTemplate, 2048);
  templateIssues(checksumTemplate, 'checksum.urlTemplate', issues);

  const architectures = {};
  for (const [architecture, name] of Object.entries(input.architectures ?? {})) {
    if (!['arm64', 'x86_64'].includes(architecture)) {
      issues.push({
        path: `architectures.${architecture}`,
        message: 'architecture must be arm64 or x86_64',
      });
    } else if (name !== '' && name !== undefined) {
      if (!ARCH_NAME.test(String(name))) {
        issues.push({
          path: `architectures.${architecture}`,
          message: 'architecture name is invalid',
        });
      } else {
        architectures[architecture] = String(name);
      }
    }
  }

  if (issues.length) throw invalid(issues);
  return {
    enabled: input.enabled === true,
    source,
    tagPattern,
    track,
    versionTemplate,
    urlTemplate,
    ...(expectedTemplate ? { expectedTemplate } : {}),
    checksum: { algorithm, urlTemplate: checksumTemplate },
    architectures,
    autoPublish: input.autoPublish === true,
    autoRecommend: input.autoRecommend === true,
  };
};

export const renderTemplate = (template, values) =>
  template.replaceAll(TOKEN, (_match, token) => {
    if (!TEMPLATE_TOKENS.has(token)) throw new Error(`unknown placeholder {${token}}`);
    return String(values[token] ?? '');
  });

// Releases whose tag matches the pattern, with their numeric version parts.
// A part the pattern does not capture counts as 0.
export const parseReleaseTags = (tags, feed) => {
  const pattern = new RegExp(feed.tagPattern);
  const releases = [];
  for (const tag of tags) {
    if (typeof tag !== 'string' || !tag || tag.length > MAX_TAG_LENGTH) continue;
    const match = pattern.exec(tag);
    if (!match) continue;
    const parts = {};
    let numeric = true;
    for (const name of VERSION_PARTS) {
      const value = match.groups?.[name];
      if (value === undefined) continue;
      if (!/^\d{1,9}$/.test(value)) numeric = false;
      parts[name] = value;
    }
    if (!numeric) continue;
    const values = { ...parts, tag, tagEncoded: encodeURIComponent(tag) };
    releases.push({
      tag,
      parts,
      order: VERSION_PARTS.map((name) => Number(parts[name] ?? 0)),
      version: renderTemplate(feed.versionTemplate, values),
    });
  }
  return releases;
};

const compareOrder = (left, right) => {
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return left[index] - right[index];
  }
  return 0;
};

// The newest release after the current version on the feed's track. The
// current version is found in the feed by its rendered version, so versions
// compare on their numeric parts, never as text.
export const selectRelease = (releases, currentVersion, track) => {
  const current = releases.find((release) => release.version === currentVersion);
  if (!current) return { status: 'CURRENT_NOT_IN_FEED' };
  const sameTrack = (release) =>
    release.order[0] === current.order[0] &&
    (track === 'minor' || release.order[1] === current.order[1]);
  const newer = releases
    .filter((release) => sameTrack(release) && compareOrder(release.order, current.order) > 0)
    .toSorted((left, right) => compareOrder(right.order, left.order));
  return newer.length
    ? { status: 'NEW_RELEASE', current, release: newer[0] }
    : { status: 'UP_TO_DATE', current };
};

// The versions a check follows: of the given published versions, the newest
// on each line the feed finds them in. A line is a major for the minor track
// and a major.minor for the patch track, so a family can keep several lines
// (for example 17 and 21) and each gets its own releases. Versions the feed
// does not list are returned apart.
export const followedVersions = (versions, releases, track) => {
  const width = track === 'minor' ? 1 : 2;
  const heads = new Map();
  const missing = [];
  for (const version of versions) {
    const release = releases.find((item) => item.version === version.definition.version);
    if (!release) {
      missing.push(version);
      continue;
    }
    const line = release.order.slice(0, width).join('.');
    const head = heads.get(line);
    if (!head || compareOrder(release.order, head.release.order) > 0) {
      heads.set(line, { version, release });
    }
  }
  return {
    followed: [...heads.values()]
      .toSorted((left, right) => compareOrder(right.release.order, left.release.order))
      .map((head) => head.version),
    missing,
  };
};

// Addresses a feed must not resolve to: private, loopback, link-local,
// shared, benchmark, multicast and reserved ranges. BlockList also matches
// IPv4-mapped IPv6 forms such as ::ffff:7f00:1 against the IPv4 ranges.
const NON_PUBLIC = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 3],
]) {
  NON_PUBLIC.addSubnet(network, prefix, 'ipv4');
}
for (const [network, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001:db8::', 32],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
]) {
  NON_PUBLIC.addSubnet(network, prefix, 'ipv6');
}
export const privateAddress = (address) => {
  const family = isIP(address);
  if (!family) return true;
  return NON_PUBLIC.check(address, family === 4 ? 'ipv4' : 'ipv6');
};

// Fetches a public HTTPS resource, checking every redirect target resolves to
// a public address, and reads at most 4 MiB of it.
// Reads a response body as text, counting bytes as they arrive, and cancels
// the stream as soon as it passes the limit, so a body without
// Content-Length is never buffered whole.
const readBounded = async (response, where) => {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_FEED_BYTES) {
      await reader.cancel();
      throw new Error(`${where} is larger than 4 MiB`);
    }
    chunks.push(value);
  }
  // TextDecoder drops a leading UTF-8 byte-order mark, as response.text() does.
  return new TextDecoder().decode(Buffer.concat(chunks));
};

export const createPublicFetch = ({ fetchImpl = fetch, lookup = dns.lookup } = {}) => {
  const assertPublic = async (url) => {
    if (url.protocol !== 'https:' || url.username || url.password) {
      throw new Error(`${url.host} is not a credential-free HTTPS URL`);
    }
    const addresses = await lookup(url.hostname, { all: true, verbatim: true });
    if (!addresses.length || addresses.some(({ address }) => privateAddress(address))) {
      throw new Error(`${url.hostname} does not resolve to a public address`);
    }
  };
  return async (requested, { headers = {} } = {}) => {
    let url = new URL(requested);
    for (let redirect = 0; redirect <= 5; redirect += 1) {
      await assertPublic(url);
      const response = await fetchImpl(url, {
        headers: { 'user-agent': 'managed-tool-releases', ...headers },
        redirect: 'manual',
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        if (!location) throw new Error(`${url.host} redirected without a location`);
        url = new URL(location, url);
        continue;
      }
      if (!response.ok)
        throw new Error(`${url.host}${url.pathname} answered HTTP ${response.status}`);
      if (Number(response.headers.get('content-length') || 0) > MAX_FEED_BYTES) {
        await response.body?.cancel();
        throw new Error(`${url.host}${url.pathname} is larger than 4 MiB`);
      }
      return readBounded(response, `${url.host}${url.pathname}`);
    }
    throw new Error('too many redirects');
  };
};

const parseJson = (body, where) => {
  try {
    return JSON.parse(body);
  } catch {
    throw new Error(`${where} is not JSON`);
  }
};

// The release tags a feed lists, newest first where the publisher orders them.
export const readReleaseTags = async (feed, fetchText) => {
  const { source } = feed;
  if (source.type === 'github-tags') {
    // Every tag, from the refs API: the releases API carries each release's
    // assets and runs to tens of MiB for publishers with many downloads. The
    // tag pattern excludes pre-release tags, and a tag without its download
    // fails at the checksum, so it is drafted on a later check.
    const url = `https://api.github.com/repos/${source.repository}/git/matching-refs/tags/`;
    const refs = parseJson(
      await fetchText(url, { headers: { accept: 'application/vnd.github+json' } }),
      'GitHub tags',
    );
    if (!Array.isArray(refs)) throw new Error('GitHub tags is not a list');
    return refs.map((ref) => String(ref?.ref ?? '').replace(/^refs\/tags\//, ''));
  }
  if (source.type === 'gitlab-releases') {
    const base = (source.url || 'https://gitlab.com').replace(/\/+$/, '');
    const url = `${base}/api/v4/projects/${encodeURIComponent(source.repository)}/releases?per_page=100`;
    const releases = parseJson(await fetchText(url), 'GitLab releases');
    if (!Array.isArray(releases)) throw new Error('GitLab releases is not a list');
    return releases
      .filter((release) => !release?.upcoming_release)
      .map((release) => release?.tag_name);
  }
  if (source.type === 'json') {
    let items = parseJson(await fetchText(source.url), 'The release feed');
    for (const key of source.path ? source.path.split('.') : []) items = items?.[key];
    if (!Array.isArray(items)) throw new Error('The release feed path is not a list');
    return items.map((item) => (source.field ? item?.[source.field] : item));
  }
  // html-index: the last path segment of every link, as directory listings
  // and download pages name releases.
  const body = await fetchText(source.url);
  return [...body.matchAll(/href\s*=\s*["']([^"'#?]+)/gi)].map((match) => {
    const segment = match[1].replace(/\/+$/, '').split('/').at(-1);
    try {
      return decodeURIComponent(segment);
    } catch {
      return segment;
    }
  });
};

// The publisher checksum for a download: the digest on the line naming the
// file, or the only digest in the document.
export const findChecksum = (body, fileName, algorithm) => {
  const length = algorithm === 'sha512' ? 128 : 64;
  const digest = new RegExp(`\\b[a-f0-9]{${length}}\\b`, 'gi');
  const named = body.split('\n').find((line) => fileName && line.includes(fileName));
  const onLine = named?.match(digest);
  if (onLine?.length) return onLine[0].toLowerCase();
  const all = [...new Set((body.match(digest) ?? []).map((value) => value.toLowerCase()))];
  return all.length === 1 ? all[0] : null;
};

// A draft of the release for one architecture: the followed definition
// with the new version, download and checksum. Everything else (installer,
// executables, dependencies, verification) carries over.
export const draftReleaseDefinition = async ({ base, feed, release, fetchText }) => {
  const architecture = toolArchitecture(base);
  const values = {
    ...release.parts,
    tag: release.tag,
    tagEncoded: encodeURIComponent(release.tag),
    version: release.version,
    arch: feed.architectures[architecture] ?? architecture,
  };
  const url = renderTemplate(feed.urlTemplate, values);
  const fileName = decodeURIComponent(new URL(url).pathname.split('/').at(-1) ?? '');
  const checksumUrl = renderTemplate(feed.checksum.urlTemplate, { ...values, url, fileName });
  const checksum = findChecksum(await fetchText(checksumUrl), fileName, feed.checksum.algorithm);
  if (!checksum)
    throw new Error(`No ${feed.checksum.algorithm} checksum for ${fileName} at ${checksumUrl}`);
  const previous = base.version;
  const expected = feed.expectedTemplate
    ? renderTemplate(feed.expectedTemplate, values)
    : String(base.verification?.versionCommand?.expected ?? '').replaceAll(
        previous,
        release.version,
      );
  return normalizeToolVersionDefinition({
    ...structuredClone(base),
    version: release.version,
    source: {
      type: 'https',
      url,
      expectedChecksum: {
        algorithm: feed.checksum.algorithm,
        value: checksum,
        evidenceUrl: checksumUrl,
      },
    },
    verification: {
      ...structuredClone(base.verification),
      versionCommand: { ...base.verification.versionCommand, expected },
    },
  });
};
