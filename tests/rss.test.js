import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import test from 'node:test';
import lodash from 'lodash';
import { createRequire } from 'node:module';

async function load(file, imports, globals = {}) {
    const context = vm.createContext({
        URL, logger: { info() {}, warn() {}, error() {} },
        plugin: class { constructor(options) { Object.assign(this, options); } }, ...globals
    });
    const url = new URL(file, import.meta.url);
    const module = new vm.SourceTextModule(await fs.readFile(url, 'utf8'), {
        context, initializeImportMeta: meta => { meta.url = url.href; }
    });
    await module.link(name => {
        assert.ok(imports[name], `Unexpected import: ${name}`);
        return new vm.SyntheticModule(Object.keys(imports[name]), function () {
            for (const [key, value] of Object.entries(imports[name])) this.setExport(key, value);
        }, { context });
    });
    await module.evaluate();
    return module.namespace;
}

const items = Array.from({ length: 4 }, (_, i) => ({ title: `游戏${i}`, link: `https://example.com/${i}` }));
const subscription = { name: 'Steam史低', url: 'https://example.com/rss', group: [123], merge_forward: true };

async function harness({ subs = [subscription], entries = items.slice(0, 2), config = {}, first = false, send } = {}) {
    const sent = [], records = [], initial = [], rendered = [];
    let elapsed = 0;
    const rss = { subscribe_list: structuredClone(subs), ...config };
    const Bot = {
        uin: 999,
        pickGroup: () => ({ makeForwardMsg: async nodes => ({ type: 'forward', nodes }) }),
        sendGroupMsg: async (id, message) => {
            sent.push({ id, message, elapsed });
            return send ? send(id, message) : { message_id: 'ok' };
        }
    };
    const module = await load('../model/services/RssService.js', {
        'rss-parser': { default: class {} },
        '../../components/Config.js': { default: { getConfig: () => ({ rss }) } },
        '../../components/Data.js': { default: { sleep: async ms => { elapsed += ms; } } },
        'moment': { default: () => {} },
        'lodash': { default: lodash },
        '../sqlite3/RssDb.js': { RssHistory: {
            count: () => first ? 0 : 1,
            findOne: (feedUrl, guid) => records.some(record => record.feedUrl === feedUrl && record.guid === guid),
            create: record => records.push(record), bulkCreate: rows => initial.push(...rows)
        } },
        '../../components/lib/Render.js': { default: { render: async (path, data) => {
            rendered.push({ path, data });
            return { type: 'image', title: data.title };
        } } },
        'node:module': { createRequire }
    }, { Bot, segment: { image: file => ({ type: 'image', file }) } });
    const service = module.default;
    service.fetchFeed = async () => ({ title: 'Feed', items: entries });
    return { service, sent, records, initial, rss, Bot, rendered };
}

const photo = {
    ...items[0],
    content: '<img src="/a.jpg"><img data-src="//cdn.example.com/b.png"><img src="a.jpg"><video poster="/c.jpg"></video>'
};

test('the default still renders the card and switching to direct images takes effect next run', async () => {
    const h = await harness({ entries: [{ ...photo, content: '<p>说明</p>' + photo.content }] });
    assert.equal((await h.service.task(true)).pushed, 1);
    const { path, data } = h.rendered[0];
    assert.equal(path, 'html/rss/rss');
    assert.equal(data.content, '<p>说明</p>');
    assert.equal(data.images.length, 3);
    h.rss.direct_image = true;
    assert.equal((await h.service.task(true)).pushed, 1);
    assert.equal(h.rendered.length, 1);
    assert.equal(h.sent[1].message.nodes[0].message.length, 3);
});

test('direct delivery sends one native gallery per entry, followed by one quoted caption', async () => {
    const h = await harness({ config: { direct_image: true }, subs: [{ ...subscription, merge_forward: false }], entries: [photo] });
    h.service.render = async () => assert.fail('direct images must bypass the HTML renderer');
    assert.equal((await h.service.task()).pushed, 1);
    assert.equal(h.sent.length, 2);
    assert.deepEqual(Array.from(h.sent[0].message), [
        { type: 'image', file: 'https://example.com/a.jpg' },
        { type: 'image', file: 'https://cdn.example.com/b.png' },
        { type: 'image', file: 'https://example.com/c.jpg' }
    ]);
    assert.equal(h.sent[1].message[0].id, 'ok');
    assert.match(h.sent[1].message[1], /游戏0/);
    assert.equal(h.records.length, 1);
    assert.equal((await h.service.task()).pushed, 0);
});

test('direct mode handles encoded HTML, image enclosures, proxies and invalid image sources', async () => {
    const h = await harness({
        config: { direct_image: true, text_push: false, proxyApi: { enabled: true, url: 'https://proxy.example.com/?src={{url}}' } },
        entries: [
            { ...items[0], content: '摘要', 'content:encoded': '<img src="data:,x" data-original="a.jpg"><img src="file:///tmp/a">' },
            { ...items[1], enclosure: { type: 'image/jpeg', url: '/b.jpg' } },
            { ...items[2], enclosure: { type: 'audio/mpeg', url: '/audio.mp3' } }
        ]
    });
    assert.equal((await h.service.task(true)).pushed, 2);
    const nodes = h.sent[0].message.nodes;
    assert.deepEqual(Array.from(nodes, n => n.message.file), ['b', 'a'].map(name =>
        'https://proxy.example.com/?src=' + encodeURIComponent(`https://example.com/${name}.jpg`)));
    assert.equal(h.records.length, 0);
});

for (const mode of ['ordinary', 'subscription', 'global']) {
    test(`direct image-only delivery skips missing images without losing adjacent entries (${mode})`, async () => {
        const h = await harness({
            subs: [{ ...subscription, direct_image: true, merge_forward: mode === 'subscription' }],
            config: { text_push: false, merge_forward: mode === 'global' }, entries: [photo, items[1]]
        });
        h.service.render = async () => assert.fail('no HTML fallback');
        assert.equal((await h.service.task()).pushed, 1);
        assert.equal(h.sent.length, 1);
        const msg = h.sent[0].message;
        const images = mode === 'ordinary' ? msg : msg.nodes[0].message;
        assert.equal(images.length, 3);
        assert.deepEqual(h.records.map(r => r.title), [photo.title]);
        assert.equal((await h.service.task()).pushed, 0);
        assert.equal(h.sent.length, 1);
    });
}

test('a global forward can mix direct galleries, missing images and explicit card overrides', async () => {
    const h = await harness({
        config: { direct_image: true, merge_forward: true }, entries: [items[1], photo],
        subs: [subscription, { ...subscription, url: 'https://example.com/cards', direct_image: false }]
    });
    assert.equal((await h.service.task()).pushed, 4);
    const nodes = h.sent[0].message.nodes;
    assert.equal(nodes.length, 7);
    assert.equal(nodes[0].message.length, 3);
    assert.equal(nodes[1].message.title, photo.title);
    assert.equal(nodes[3].message[0].seq, nodes[0].seq);
    assert.match(nodes[4].message, /游戏1/);
    assert.equal(nodes[5].message[0].seq, nodes[1].seq);
    assert.equal(nodes[6].message[0].seq, nodes[2].seq);
});

test('missing or rejected direct images use text only when enabled and record only successful sends', async () => {
    const h = await harness({
        config: { direct_image: true }, subs: [{ ...subscription, merge_forward: false }],
        entries: [photo, items[1]], send: (id, msg) => typeof msg === 'string' && msg.includes(photo.title)
    });
    assert.equal((await h.service.task()).pushed, 1);
    assert.equal(h.sent.length, 3);
    assert.match(h.sent[0].message, /游戏1/);
    assert.match(h.sent[2].message, /游戏0/);
    assert.deepEqual(h.records.map(r => r.title), [photo.title]);
});

test('a rejected direct gallery retries as a text forward without exposing image URLs', async () => {
    const h = await harness({ config: { direct_image: true }, send: (id, msg) => {
        if (typeof msg.nodes[0].message !== 'string') throw new Error('https://private.example.com/?key=secret');
        return true;
    } });
    assert.equal(await h.service.broadcastMerged(subscription, {}, [photo]), true);
    assert.equal(h.sent.length, 2);
    assert.equal(h.sent[1].message.type, 'forward');
    assert.equal(h.sent[1].elapsed, 10000);
    assert.match(h.sent[1].message.nodes[0].message, /游戏0/);
    assert.doesNotMatch(h.sent[1].message.nodes[0].message, /secret|private|\.jpg|\.png/);
    h.rss.text_push = false;
    assert.equal(await h.service.broadcastMerged(subscription, {}, [photo]), false);
    assert.equal(h.sent.length, 3);
});

for (const globalMerge of [false, true]) {
    test(`backlog is sent in paced batches and checkpointed (global=${globalMerge})`, async () => {
        const entries = Array.from({ length: 13 }, (_, i) => ({ title: `Entry${i}`, link: `https://example.com/backlog/${i}` }));
        const h = await harness({ entries, config: { merge_forward: globalMerge }, send: (id, message) => {
            if (message.nodes.length > 10) throw new Error('request timeout: oversized forward');
            return true;
        } });
        let rendered = 0;
        h.service.render = async (sub, feed, item) => {
            if (rendered === 5) assert.equal(h.records.length, 5, 'save first batch before rendering the next');
            rendered++;
            return { type: 'image', title: item.title };
        };
        assert.equal((await h.service.task()).pushed, 13);
        assert.deepEqual(h.sent.map(s => s.message.nodes.length), [10, 10, 6]);
        assert.ok(h.sent.slice(1).every((s, i) => s.elapsed - h.sent[i].elapsed >= 10000));
        assert.deepEqual(h.sent.flatMap(s => Array.from(s.message.nodes.filter(n => n.message.type === 'image'), n => n.message.title)), [...entries].reverse().map(item => item.title));
        for (const { message } of h.sent) {
            const images = message.nodes.filter(n => n.message.type === 'image');
            const texts = message.nodes.slice(images.length);
            texts.forEach((node, i) => assert.equal(node.message[0].seq, images[i].seq));
        }
        assert.equal(h.records.length, 13);
        assert.equal((await h.service.task()).pushed, 0);
    });

    test(`only failed backlog batches are retried (global=${globalMerge})`, async () => {
        const entries = Array.from({ length: 12 }, (_, i) => ({ title: `Entry${i}`, link: `https://example.com/retry/${i}` }));
        let fail = true;
        const h = await harness({ entries, config: { merge_forward: globalMerge, text_push: false }, send: (id, message) => {
            return !(fail && message.nodes.some(n => n.message.title === 'Entry6'));
        } });
        assert.equal((await h.service.task()).pushed, 7);
        assert.equal(h.records.length, 7);
        fail = false;
        assert.equal((await h.service.task()).pushed, 5);
        assert.equal(h.records.length, 12);
        assert.equal(h.service.taskRunning, false);
    });
}

test('text fallback waits before retrying a failed image forward', async () => {
    const h = await harness({ send: (id, message) => !message.nodes.some(n => n.message.type === 'image') });
    assert.equal((await h.service.task()).pushed, 2);
    assert.equal(h.sent.length, 2);
    assert.ok(h.sent[1].elapsed - h.sent[0].elapsed >= 10000);
});

test('large image-only backlog avoids oversized forward timeouts', async () => {
    const entries = Array.from({ length: 100 }, (_, i) => ({ title: `Entry${i}`, link: `https://example.com/large/${i}` }));
    const h = await harness({ entries, config: { merge_forward: true, text_push: false }, send: (id, message) => {
        if (message.nodes.length > 5) throw new Error('request timeout: oversized forward');
        return true;
    } });
    assert.equal((await h.service.task()).pushed, 100);
    assert.equal(h.sent.length, 20);
    assert.equal(h.records.length, 100);
});

test('overlapping checks cannot resend a running backlog', async () => {
    let release, started;
    const sending = new Promise(resolve => { started = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    const h = await harness({ send: async () => { started(); await gate; return true; } });
    const running = h.service.task();
    await sending;
    try {
        assert.equal((await h.service.task()).skipped, true);
        assert.equal((await h.service.task(true)).skipped, true);
        assert.equal(h.sent.length, 1);
    } finally {
        release();
        await running;
    }
    assert.equal(h.service.taskRunning, false);
});

for (const count of [1, 3]) {
    test(`${count} new items produce one forward and retain item ordering`, async () => {
        const h = await harness({ entries: items.slice(0, count) });
        const result = await h.service.task();
        assert.equal(h.sent.length, 1);
        assert.equal(h.sent[0].message.type, 'forward');
        const nodes = h.sent[0].message.nodes;
        assert.equal(nodes.length, count * 2);
        assert.ok(nodes.slice(0, count).every(n => n.message.type === 'image'));
        assert.match(nodes[count].message[1], new RegExp(`游戏${count - 1}`));
        for (let i = 0; i < count; i++) {
            const quote = nodes[count + i].message[0];
            assert.equal(quote.type, 'quote');
            assert.equal(quote.seq, nodes[i].seq);
            assert.equal(quote.time, nodes[i].time);
            assert.equal(quote.user_id, nodes[i].user_id);
        }
        assert.equal(h.records.length, count);
        assert.equal(result.pushed, count);
    });
}

test('disabled or missing switches preserve individual delivery, independently per subscription', async () => {
    const h = await harness({ subs: [subscription, { ...subscription, url: 'https://example.com/other', merge_forward: false }, { ...subscription, url: 'https://example.com/legacy', merge_forward: undefined }] });
    await h.service.task();
    assert.equal(h.sent.length, 9);
    assert.equal(h.sent.filter(s => s.message.type === 'forward').length, 1);
    assert.equal(h.sent.filter(s => s.message.type === 'image').length, 4);
});

test('separate subscriptions never share a forward', async () => {
    const h = await harness({ subs: [subscription, { ...subscription, name: '另一订阅', url: 'https://example.com/other' }] });
    await h.service.task();
    assert.equal(h.sent.length, 2);
    assert.equal(h.sent[0].message.nodes[0].nickname, 'Steam史低');
    assert.equal(h.sent[1].message.nodes[0].nickname, '另一订阅');
});

test('image send failures retry as a text-only forward, never as ordinary messages', async () => {
    const h = await harness({ send: (id, message) => {
        assert.equal(message.type, 'forward');
        if (message.nodes.some(n => n.message.type === 'image')) throw new Error('image failed');
        return true;
    } });
    const result = await h.service.task();
    assert.equal(h.sent.length, 2);
    assert.ok(h.sent[1].message.nodes.every(n => typeof n.message === 'string'));
    assert.equal(result.pushed, 2);
});

test('render failure can become text inside a one-node forward', async () => {
    const h = await harness({ entries: items.slice(0, 1) });
    h.service.render = async () => null;
    await h.service.task();
    assert.equal(h.sent[0].message.nodes.length, 1);
    assert.equal(typeof h.sent[0].message.nodes[0].message, 'string');
});

test('render failure with text disabled leaves the entire batch unrecorded', async () => {
    const h = await harness({ config: { text_push: false } });
    h.service.render = async (sub, feed, item) => item === items[0] ? null : { type: 'image' };
    assert.equal((await h.service.task()).pushed, 0);
    assert.equal(h.sent.length, 0);
    assert.equal(h.records.length, 0);
});

test('failed forward stays unrecorded and task lock is released', async () => {
    const h = await harness({ send: () => false });
    assert.equal((await h.service.task()).pushed, 0);
    assert.equal(h.records.length, 0);
    assert.equal(h.service.taskRunning, false);
});

test('first subscription seeds history; forced push still sends latest three without recording', async () => {
    const h = await harness({ first: true, entries: items });
    assert.equal((await h.service.task()).pushed, 0);
    assert.equal(h.initial.length, 4);
    assert.equal(h.sent.length, 0);
    assert.equal((await h.service.task(true)).pushed, 3);
    assert.equal(h.sent[0].message.nodes.length, 6);
    assert.equal(h.records.length, 0);
});

test('default groups are deduplicated and at least one successful group preserves history semantics', async () => {
    const h = await harness({ subs: [{ ...subscription, group: [] }], config: { default_group: [123, '123', 456] }, send: id => {
        if (id === '123') throw new Error('group failed');
        return true;
    } });
    assert.equal((await h.service.task()).pushed, 2);
    assert.equal(h.sent.filter(s => s.id === '456').length, 1);
    assert.equal(h.records.length, 2);
});

async function commandHarness() {
    let rss = { push: true, subscribe_list: [structuredClone(subscription), { name: '其他', url: 'https://example.com/other', group: [] }] };
    const replies = [], writes = [];
    const module = await load('../apps/Rss.js', {
        '../model/services/RssService.js': { default: {} },
        '../components/Config.js': { default: {
            getConfig: () => ({ rss }),
            modify: (file, key, value) => { writes.push(value); rss = value; }
        } },
        'lodash': { default: lodash }
    });
    return { app: new module.Rss(), get rss() { return rss; }, writes,
        event: msg => ({ msg, reply: async text => replies.push(text) }), replies };
}

test('global mode combines all subscriptions even when their individual switches are disabled', async () => {
    const h = await harness({ config: { merge_forward: true }, subs: [
        { ...subscription, merge_forward: false },
        { ...subscription, name: '另一订阅', url: 'https://example.com/other', merge_forward: false }
    ] });
    const result = await h.service.task();
    assert.equal(h.sent.length, 1);
    assert.equal(h.sent[0].message.nodes.length, 8);
    assert.equal(new Set(h.sent[0].message.nodes.map(n => n.nickname)).size, 2);
    assert.equal(result.pushed, 4);
    assert.equal(h.records.length, 4);
});

test('global mode routes by group, renders each item once, and counts multi-group items once', async () => {
    const h = await harness({ config: { merge_forward: true, default_group: [789] }, subs: [
        { ...subscription, group: [123, 456, '123'] },
        { ...subscription, name: '仅群123', url: 'https://example.com/other', group: [123] },
        { ...subscription, name: '默认群', url: 'https://example.com/default', group: [] }
    ] });
    let renders = 0;
    h.service.render = async () => { renders++; return { type: 'image' }; };
    assert.equal((await h.service.task()).pushed, 6);
    assert.equal(renders, 6);
    assert.equal(h.sent.length, 4);
    assert.equal(h.sent.find(s => s.id === '123').message.nodes.length, 8);
    assert.ok(h.sent.find(s => s.id === '456').message.nodes.every(n => n.nickname === 'Steam史低'));
    assert.ok(h.sent.find(s => s.id === '789').message.nodes.every(n => n.nickname === '默认群'));
    assert.equal(h.sent.filter(s => s.id === '789').length, 2);
    assert.equal(h.records.length, 6);
});

test('global mode sends one image and its quoted text but no message for an empty check', async () => {
    const h = await harness({ config: { merge_forward: true }, entries: items.slice(0, 1) });
    await h.service.task();
    assert.equal(h.sent[0].message.nodes.length, 2);
    const empty = await harness({ config: { merge_forward: true }, entries: [] });
    assert.equal((await empty.service.task()).pushed, 0);
    assert.equal(empty.sent.length, 0);
});

test('global mode records only entries delivered to a successful target group', async () => {
    const h = await harness({ config: { merge_forward: true }, subs: [
        subscription, { ...subscription, name: '失败订阅', url: 'https://example.com/failed', group: [456] }
    ], send: id => id === '123' });
    assert.equal((await h.service.task()).pushed, 2);
    assert.equal(h.records.length, 2);
    assert.ok(h.records.every(r => r.feedUrl === subscription.url));
});

test('forced global checks merge three items per source without recording history', async () => {
    const h = await harness({ config: { merge_forward: true }, entries: items, subs: [
        subscription, { ...subscription, name: '其他', url: 'https://example.com/other' }
    ] });
    assert.equal((await h.service.task(true)).pushed, 6);
    assert.equal(h.sent.length, 2);
    assert.deepEqual(h.sent.map(s => s.message.nodes.length), [10, 2]);
    assert.equal(h.records.length, 0);
});

test('global switch preserves subscription settings and is master-only', async () => {
    const h = await commandHarness();
    const original = JSON.stringify(h.rss.subscribe_list);
    assert.equal(h.app.rule.find(r => r.fnc === 'globalMergeSwitch').permission, 'master');
    await h.app.globalMergeSwitch(h.event('#rss 开启全局合并推送'));
    assert.equal(h.rss.merge_forward, true);
    await h.app.list(h.event('#rss list'));
    assert.match(h.replies.at(-1), /全局合并推送: 开启/);
    await h.app.globalMergeSwitch(h.event('#rss 关闭全局合并推送'));
    assert.equal(h.rss.merge_forward, false);
    assert.equal(JSON.stringify(h.rss.subscribe_list), original);
});

test('master can toggle direct images globally and override or reset one subscription', async () => {
    const h = await commandHarness();
    const before = JSON.stringify(h.rss.subscribe_list);
    const rule = h.app.rule.find(r => r.fnc === 'imageSwitch');
    assert.equal(rule.permission, 'master');
    const run = async msg => {
        assert.match(msg, new RegExp(rule.reg));
        await h.app.imageSwitch(h.event(msg));
    };
    await run('#rss 开启图片直发');
    assert.equal(h.rss.direct_image, true);
    await run('#rss 关闭图片直发 1');
    assert.equal(h.rss.subscribe_list[0].direct_image, false);
    await h.app.list(h.event('#rss list'));
    assert.match(h.replies.at(-1), /全局图片直发: 开启/);
    assert.doesNotMatch(h.replies.at(-1), /https?:\/\//);
    assert.match(h.replies.at(-1), /图片直发: 关闭/);
    assert.match(h.replies.at(-1), /图片直发: 开启（跟随全局）/);
    await run('#rss 关闭图片直发');
    assert.equal(h.rss.direct_image, false);
    await run('#rss 开启图片直发 Steam史低');
    assert.equal(h.rss.subscribe_list[0].direct_image, true);
    await run(`#rss 重置图片直发 ${subscription.url}`);
    assert.equal(JSON.stringify(h.rss.subscribe_list), before);
    await h.app.help(h.event('#rss 帮助'));
    assert.match(h.replies.at(-1), /图片直发/);
});

test('invalid direct image selectors never change the global or individual settings', async () => {
    const h = await commandHarness();
    h.rss.subscribe_list.push({ name: '其他', url: 'https://example.com/duplicate' });
    for (const cmd of ['重置图片直发', '开启图片直发 0', '关闭图片直发 未知', '开启图片直发 其他']) {
        await h.app.imageSwitch(h.event(`#rss ${cmd}`));
    }
    assert.equal(h.writes.length, 0);
});

test('master-only switch supports name, index and URL; list reflects saved state', async () => {
    const h = await commandHarness();
    assert.equal(h.app.rule.find(r => r.fnc === 'mergeSwitch').permission, 'master');
    for (const target of ['Steam史低', '1', subscription.url]) {
        await h.app.mergeSwitch(h.event(`#rss 关闭合并推送 ${target}`));
        assert.equal(h.rss.subscribe_list[0].merge_forward, false);
        await h.app.mergeSwitch(h.event(`#rss 开启合并推送 ${target}`));
        assert.equal(h.rss.subscribe_list[0].merge_forward, true);
        assert.equal(h.rss.subscribe_list[1].merge_forward, undefined);
        assert.equal(h.rss.push, true);
    }
    await h.app.list(h.event('#rss list'));
    assert.match(h.replies.at(-1), /合并推送: 开启/);
    assert.match(h.replies.at(-1), /合并推送: 关闭/);
});

test('missing, unknown and ambiguous subscription selectors never modify config', async () => {
    const h = await commandHarness();
    for (const target of ['', '0', '99', '不存在']) await h.app.mergeSwitch(h.event(`#rss 开启合并推送 ${target}`));
    h.rss.subscribe_list.push({ name: 'Steam史低', url: 'https://example.com/duplicate' });
    await h.app.mergeSwitch(h.event('#rss 开启合并推送 Steam史低'));
    assert.equal(h.writes.length, 0);
    assert.match(h.replies.at(-1), /重复/);
});

test('ordinary push sends an image first and quotes its returned message ID in the following text', async () => {
    const h = await harness({ subs: [{ ...subscription, merge_forward: false }], entries: items.slice(0, 1) });
    assert.equal((await h.service.task()).pushed, 1);
    assert.equal(h.sent.length, 2);
    assert.equal(h.sent[0].message.type, 'image');
    assert.equal(h.sent[1].message[0].type, 'reply');
    assert.equal(h.sent[1].message[0].id, 'ok');
    assert.match(h.sent[1].message[1], /游戏0/);
});

test('failed quoted text does not repeat an already successful image', async () => {
    const h = await harness({ subs: [{ ...subscription, merge_forward: false }], entries: items.slice(0, 1),
        send: (id, message) => {
            if (Array.isArray(message)) throw new Error('text rejected');
            return { message_id: 'image-id' };
        }
    });
    assert.equal((await h.service.task()).pushed, 1);
    assert.equal(h.sent.length, 2);
    assert.equal(h.records.length, 1);
});

test('ordinary adapter without a receipt ID does not invent an image reference', async () => {
    const h = await harness({ subs: [{ ...subscription, merge_forward: false }], entries: items.slice(0, 1), send: () => true });
    assert.equal((await h.service.task()).pushed, 1);
    assert.equal(h.sent.length, 1);
    assert.equal(h.sent[0].message.type, 'image');
});

test('text disabled produces only images for ordinary, subscription and global merge modes', async () => {
    for (const mode of ['ordinary', 'subscription', 'global']) {
        const h = await harness({
            config: { text_push: false, merge_forward: mode === 'global' },
            subs: [{ ...subscription, merge_forward: mode === 'subscription' }]
        });
        assert.equal((await h.service.task()).pushed, 2);
        if (mode === 'ordinary') {
            assert.equal(h.sent.length, 2);
            assert.ok(h.sent.every(s => s.message.type === 'image'));
        } else {
            assert.equal(h.sent.length, 1);
            assert.equal(h.sent[0].message.nodes.length, 2);
            assert.ok(h.sent[0].message.nodes.every(n => n.message.type === 'image'));
        }
    }
});

test('image-only merge never retries failed delivery as text', async () => {
    const h = await harness({ config: { text_push: false }, send: () => { throw new Error('failed'); } });
    assert.equal((await h.service.task()).pushed, 0);
    assert.equal(h.sent.length, 1);
    assert.ok(h.sent[0].message.nodes.every(n => n.message.type === 'image'));
    assert.equal(h.records.length, 0);
});

test('mixed render results keep all text last and quote only the matching successful image', async () => {
    const h = await harness({ config: { merge_forward: true }, entries: items.slice(0, 3) });
    h.service.render = async (sub, feed, item) => item === items[1] ? null : { type: 'image', title: item.title };
    assert.equal((await h.service.task()).pushed, 3);
    const nodes = h.sent[0].message.nodes;
    assert.equal(nodes.length, 5);
    assert.equal(nodes[0].message.title, '游戏2');
    assert.equal(nodes[1].message.title, '游戏0');
    assert.equal(nodes[2].message[0].seq, nodes[0].seq);
    assert.match(nodes[2].message[1], /游戏2/);
    assert.equal(typeof nodes[3].message, 'string');
    assert.match(nodes[3].message, /游戏1/);
    assert.equal(nodes[4].message[0].seq, nodes[1].seq);
    assert.match(nodes[4].message[1], /游戏0/);
    assert.equal(new Set(nodes.map(n => n.seq)).size, nodes.length);
});

test('text command saves the unified setting without changing merge preferences', async () => {
    const h = await commandHarness();
    const before = JSON.stringify(h.rss.subscribe_list);
    await h.app.textSwitch(h.event('#rss 关闭文本推送'));
    assert.equal(h.rss.text_push, false);
    assert.match(h.replies.at(-1), /仅发送图片/);
    await h.app.textSwitch(h.event('#rss 开启文本推送'));
    assert.equal(h.rss.text_push, true);
    assert.match(h.replies.at(-1), /引用图片/);
    assert.equal(JSON.stringify(h.rss.subscribe_list), before);
});
