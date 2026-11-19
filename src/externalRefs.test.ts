import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { buildGlbWithExternalReferences, buildSideTableGlb, toArrayBuffer } from '../scripts/glbBuilder.mjs';
import { analyzeGlb } from './analysis';
import { findExternalReferences, isEmbeddedDataUri } from './externalRefs';

const PNG_DATA = 'data:image/png;base64,iVBORw0KGgo=';

const refsFor = (json: Record<string, unknown>) => findExternalReferences(json);

describe('findExternalReferences', () => {
  it('flags HTTP and HTTPS buffers and images', () => {
    const refs = refsFor({
      buffers: [{ uri: 'http://example.test/a.bin' }, { uri: 'https://example.test/b.bin' }],
      images: [{ uri: 'HTTPS://example.test/c.png' }],
    });
    expect(refs.map((r) => [r.kind, r.index, r.category])).toEqual([
      ['buffer', 0, 'http'],
      ['buffer', 1, 'https'],
      ['image', 0, 'https'],
    ]);
  });

  it('flags relative paths, protocol-relative URLs and other schemes', () => {
    const refs = refsFor({
      buffers: [{ uri: 'model.bin' }, { uri: '../up/model.bin' }, { uri: '/abs/model.bin' }, { uri: '//cdn.test/m.bin' }],
      images: [{ uri: 'file:///C:/tex.png' }, { uri: 'ftp://host/t.png' }, { uri: 'blob:https://x/uuid' }, { uri: 'C:\\tex.png' }],
    });
    expect(refs.map((r) => r.category)).toEqual([
      'relative-path', 'relative-path', 'relative-path', 'protocol-relative',
      'other-scheme', 'other-scheme', 'other-scheme', 'other-scheme',
    ]);
  });

  it('flags disguised schemes with leading whitespace or control characters', () => {
    const refs = refsFor({ buffers: [{ uri: ' http://example.test/a.bin' }, { uri: '\t\nhttps://example.test/b.bin' }] });
    expect(refs.map((r) => r.category)).toEqual(['http', 'https']);
  });

  it('allows valid embedded base64 data URIs, GLB BIN buffers and bufferView images', () => {
    const refs = refsFor({
      buffers: [{ byteLength: 10 }, { uri: 'data:application/octet-stream;base64,AAAA' }],
      images: [{ uri: PNG_DATA }, { bufferView: 3, mimeType: 'image/png' }],
    });
    expect(refs).toEqual([]);
  });

  it('flags malformed or non-base64 data URIs and non-string/empty URIs', () => {
    const refs = refsFor({
      buffers: [{ uri: 'data:application/octet-stream,rawtext' }, { uri: 'data:image/png;base64,@@@@' }, { uri: 'data:image/png;base64,AAA' }],
      images: [{ uri: 42 }, { uri: '' }],
    });
    expect(refs.map((r) => r.category)).toEqual(['malformed-data-uri', 'malformed-data-uri', 'malformed-data-uri', 'invalid', 'invalid']);
  });

  it('shortens very long URIs for display but still reports them', () => {
    const refs = refsFor({ images: [{ uri: `https://example.test/${'a'.repeat(5000)}` }] });
    expect(refs).toHaveLength(1);
    expect(refs[0]!.uri.length).toBeLessThan(260);
  });

  it('ignores malformed buffers/images containers instead of throwing', () => {
    expect(refsFor({ buffers: 'nope', images: [null, 7, 'x'] })).toEqual([]);
  });

  it('reports every http(s) URI whatever follows the scheme', () => {
    fc.assert(
      fc.property(fc.constantFrom('http://', 'https://', 'HtTp://'), fc.string(), (scheme, rest) => {
        const refs = refsFor({ images: [{ uri: scheme + rest }] });
        expect(refs).toHaveLength(1);
        expect(['http', 'https']).toContain(refs[0]!.category);
      }),
    );
  });

  it('never throws for arbitrary values in buffers/images', () => {
    fc.assert(fc.property(fc.anything(), fc.anything(), (a, b) => {
      expect(() => findExternalReferences({ buffers: a, images: b })).not.toThrow();
    }));
  });
});

describe('isEmbeddedDataUri', () => {
  it('requires padded base64 payloads', () => {
    expect(isEmbeddedDataUri(PNG_DATA)).toBe(true);
    expect(isEmbeddedDataUri('data:;base64,')).toBe(true);
    expect(isEmbeddedDataUri('data:image/png;base64,iVBORw0KGgo')).toBe(false);
  });
});

describe('analyzeGlb', () => {
  it('passes a self-contained GLB', () => {
    expect(analyzeGlb(toArrayBuffer(buildSideTableGlb())).kind).toBe('ok');
  });

  it('blocks a GLB with external buffer and image references and lists them', () => {
    const glb = buildGlbWithExternalReferences({
      bufferUris: ['https://tracker.test/model.bin', 'extra.bin'],
      imageUris: ['//cdn.test/oak.png'],
    });
    const result = analyzeGlb(toArrayBuffer(glb));
    expect(result.kind).toBe('blocked');
    if (result.kind !== 'blocked') return;
    expect(result.references.map((r) => `${r.kind}[${r.index}]:${r.category}`)).toEqual([
      'buffer[0]:https', 'buffer[1]:relative-path', 'image[0]:protocol-relative',
    ]);
  });

  it('reports an invalid file without touching references', () => {
    expect(analyzeGlb(new ArrayBuffer(3)).kind).toBe('invalid');
  });
});
