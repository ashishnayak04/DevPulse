const dns = require('node:dns').promises;
const { BlockList, isIP } = require('node:net');
const blocked = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3],
]) blocked.addSubnet(address, prefix, 'ipv4');

const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
for (const [address, prefix] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20],
]) blocked.addSubnet(address, prefix, 'ipv6');

function isPublicAddress(address) {
  const family = isIP(address);
  if (family === 4) return !blocked.check(address, 'ipv4');
  return family === 6 && globalV6.check(address, 'ipv6') && !blocked.check(address, 'ipv6');
}

const getHostname = (url) => url.hostname.replace(/^\[|\]$/g, '');

function parseHttpTarget(value) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Use an HTTP(S) URL without embedded credentials');
  }
  return url;
}

function isValidHttpTarget(value) {
  try {
    const host = getHostname(parseHttpTarget(value));
    return !isIP(host) || isPublicAddress(host);
  } catch {
    return false;
  }
}

// Use the same DNS decision for validation and connection. A redirect would
// need a new policy decision, so checks do not follow it.
async function resolvePublicHttpTarget(value, lookup = dns.lookup) {
  const url = parseHttpTarget(value);
  const hostname = getHostname(url);
  const family = isIP(hostname);
  const records = family ? [{ address: hostname, family }] : await lookup(hostname, { all: true });
  if (!records.length || records.some(({ address, family }) => isIP(address) !== family || !isPublicAddress(address))) {
    throw new Error('Destination must resolve only to public IP addresses');
  }
  const selected = records[0];
  return {
    url,
    address: selected.address,
    requestOptions: {
      proxy: false,
      maxRedirects: 0,
      lookup: (requestedHost, options, callback) => {
        if (requestedHost !== hostname) return callback(new Error('HTTP target changed after resolution'));
        if (options?.all) return callback(null, [selected]);
        return callback(null, selected.address, selected.family);
      },
    },
  };
}

module.exports = { isPublicAddress, isValidHttpTarget, resolvePublicHttpTarget };
