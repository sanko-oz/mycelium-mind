import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { collectWikiTags, rebuildTagsPage, rebuildWikiRootIndex } from '../utils/fs-utils.js';

const write = (root: string, rel: string, content: string) => {
  const f = path.join(root, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, content);
};

describe('tags page and root index', () => {
  let wiki: string;
  beforeEach(() => {
    wiki = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mm-tags-')), 'wiki');
    write(wiki, 'summaries/A.md', '---\ntitle: A\ntags:\n  - Wärmepumpe\n  - Wartung\n---\n# A\n');
    write(wiki, 'summaries/B.md', '---\ntitle: B\ntags:\n  - wärmepumpe\n---\n# B\n');
    write(wiki, 'collections/devices/Polarfuchs 9.md', '---\ntitle: Polarfuchs 9\ntags:\n  - Wärmepumpe\n---\n# P\n');
    write(wiki, 'assets/x/sources/raw.md', '---\ntags:\n  - Ignored\n---\n');
    write(wiki, 'summaries/index.md', '---\ntitle: Index\n---\n');
    fs.mkdirSync(path.join(wiki, 'overviews'), { recursive: true });
  });
  afterEach(() => { fs.rmSync(path.dirname(wiki), { recursive: true, force: true }); });

  it('groups tags case-insensitively, keeps the most frequent spelling, skips assets', () => {
    const tags = collectWikiTags(wiki);
    expect([...tags.keys()]).toEqual(['Wärmepumpe', 'Wartung']);
    expect(tags.get('Wärmepumpe')).toEqual(['collections/devices/Polarfuchs 9', 'summaries/A', 'summaries/B']);
  });

  it('writes tags.md as wikilinks without the MkDocs marker', () => {
    rebuildTagsPage(wiki);
    const md = fs.readFileSync(path.join(wiki, 'tags.md'), 'utf8');
    expect(md).toContain('## Wärmepumpe');
    expect(md).toContain('- [[collections/devices/Polarfuchs 9|Polarfuchs 9]]');
    expect(md).not.toContain('material/tags');
    expect(md).not.toContain('Ignored');
  });

  it('does not link overviews when the folder has no index page', async () => {
    await rebuildWikiRootIndex(wiki);
    expect(fs.readFileSync(path.join(wiki, 'index.md'), 'utf8')).not.toContain('overviews/index');
    write(wiki, 'overviews/index.md', '---\ntitle: Overviews\n---\n');
    await rebuildWikiRootIndex(wiki);
    expect(fs.readFileSync(path.join(wiki, 'index.md'), 'utf8')).toContain('[[overviews/index|Overviews]]');
  });
});
