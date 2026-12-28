import { isPrivateAddress } from './fetch-guard';

/**
 * The list of addresses we refuse to connect to, checked exhaustively.
 *
 * A list like this is only correct on the day it is written unless
 * something holds it still. The cost of a gap is not a bug report: it is
 * our own metadata service, database or Redis being read by whoever typed
 * the URL.
 */
describe('isPrivateAddress', () => {
  describe('refuses', () => {
    const refused: ReadonlyArray<[string, string]> = [
      ['127.0.0.1', 'loopback'],
      ['127.1.2.3', 'the rest of 127/8, which is also loopback'],
      ['0.0.0.0', 'this network'],
      ['10.0.0.1', 'RFC 1918'],
      ['172.16.0.1', 'RFC 1918, bottom of the range'],
      ['172.31.255.255', 'RFC 1918, top of the range'],
      ['192.168.1.1', 'RFC 1918'],
      ['169.254.169.254', 'cloud metadata, the one that matters most'],
      ['169.254.0.1', 'link-local'],
      ['100.64.0.1', 'carrier-grade NAT'],
      ['192.0.0.1', 'protocol assignments'],
      ['198.18.0.1', 'benchmarking'],
      ['224.0.0.1', 'multicast'],
      ['255.255.255.255', 'broadcast'],
      ['::1', 'IPv6 loopback'],
      ['::', 'IPv6 unspecified'],
      ['fe80::1', 'IPv6 link-local'],
      ['fc00::1', 'IPv6 unique local'],
      ['fd12:3456::1', 'IPv6 unique local'],
      ['ff02::1', 'IPv6 multicast'],
      ['::ffff:127.0.0.1', 'IPv4 loopback written as IPv6'],
      ['::ffff:169.254.169.254', 'metadata written as IPv6'],
      ['not-an-address', 'anything that is not an IP at all'],
      ['', 'the empty string'],
    ];

    for (const [address, why] of refused) {
      it(`${address || '(empty)'} — ${why}`, () => {
        expect(isPrivateAddress(address)).toBe(true);
      });
    }
  });

  describe('allows', () => {
    const allowed: ReadonlyArray<[string, string]> = [
      ['8.8.8.8', 'a public resolver'],
      ['1.1.1.1', 'a public resolver'],
      ['93.184.216.34', 'an ordinary public host'],
      ['172.15.0.1', 'just below the RFC 1918 block'],
      ['172.32.0.1', 'just above the RFC 1918 block'],
      ['11.0.0.1', 'just above 10/8'],
      ['9.255.255.255', 'just below 10/8'],
      ['100.63.255.255', 'just below carrier-grade NAT'],
      ['100.128.0.1', 'just above carrier-grade NAT'],
      ['169.253.0.1', 'just below link-local'],
      ['169.255.0.1', 'just above link-local'],
      ['223.255.255.255', 'the last address before multicast'],
      ['2606:4700:4700::1111', 'a public IPv6 resolver'],
    ];

    for (const [address, why] of allowed) {
      it(`${address} — ${why}`, () => {
        expect(isPrivateAddress(address)).toBe(false);
      });
    }
  });

  /**
   * The boundaries are where a hand-written range check goes wrong, and
   * being wrong by one here means either refusing a customer's real
   * website or reaching into a private network.
   */
  it('puts the RFC 1918 boundary in exactly the right place', () => {
    expect(isPrivateAddress('172.15.255.255')).toBe(false);
    expect(isPrivateAddress('172.16.0.0')).toBe(true);
    expect(isPrivateAddress('172.31.255.255')).toBe(true);
    expect(isPrivateAddress('172.32.0.0')).toBe(false);
  });
});
