// Whose request it is. The host sets x-real-ip. When that address is one of Cloudflare's, Cloudflare names
// the visitor in cf-connecting-ip. From anybody else that header is ignored, since everyone could write it.
import net from 'node:net';

// https://www.cloudflare.com/ips-v4 and ips-v6, December 2026
const RANGES = ['173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18', '108.162.192.0/18', '190.93.240.0/20', '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15', '104.16.0.0/13', '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22',
  '2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32', '2405:8100::/32', '2a06:98c0::/29', '2c0f:f248::/32'];
const cloudflare = new net.BlockList(); for (const r of RANGES) { const [a, n] = r.split('/'); cloudflare.addSubnet(a, Number(n), a.includes(':') ? 'ipv6' : 'ipv4'); }
const plain = (v) => String(v ?? '').trim().replace(/^::ffff:(?=\d+\.)/i, '');

export function visitor(q) {
  const near = plain(q.headers['x-real-ip'] ?? String(q.headers['x-forwarded-for'] ?? '').split(',').at(-1)) || plain(q.socket?.remoteAddress);
  const far = plain(q.headers['cf-connecting-ip']); let ip = near; if (net.isIP(near) && net.isIP(far) && cloudflare.check(near, net.isIP(near) === 6 ? 'ipv6' : 'ipv4')) ip = far;
  return net.isIP(ip) === 6 ? ip.split(':').slice(0, 4).join(':') : ip; // one home usually has a whole /64
}
