import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const now = Date.parse('2026-01-01T12:00:00Z');
const game = {
    title: '本周游戏', is_free_now: true, original_price: 62,
    free_start_at: now - 1000, free_end_at: now + 3600000,
    cover: 'https://cdn1.epicgames.com/game.jpg', seller: '发行商', description: '游戏介绍',
    link: 'https://store.epicgames.com/store/zh-CN/p/weekly-game'
};
const upcoming = { ...game, title: '神秘游戏', is_free_now: false, link: 'https://store.epicgames.com/store/zh-CN/p/[]' };
const primary = (...data) => ({ code: 200, data });
const official = (...elements) => ({ data: { Catalog: { searchStore: { elements } } } });
const offer = {
    title: '官方游戏', price: { totalPrice: { originalPrice: 3990, discountPrice: 0 } },
    promotions: { promotionalOffers: [{ promotionalOffers: [
        { endDate: '2025-12-31T16:00:00Z' }, { startDate: '2026-01-01T00:00:00Z', endDate: '2026-01-01T16:00:00Z' }
    ] }] },
    catalogNs: { mappings: [{ pageType: 'productHome', pageSlug: 'official-game' }] }
};

async function harness(responses, send) {
    const requests = [], replies = [], sent = [], logs = [];
    const config = { isPush: true, group_ids: [123], private_ids: [456],
        schedule: { second: 0, minute: 0, hour: 12, month: '1,2', dayOfWeek: '5,0' } };
    const deliver = kind => async (id, msg) => {
        sent.push({ kind, id, msg });
        return send ? send(id, msg) : true;
    };
    const log = (...args) => logs.push(args.map(String).join(' '));
    const context = vm.createContext({
        URL, AbortSignal, Date: class extends Date { static now() { return now; } },
        logger: { info: log, warn: log, error: log },
        segment: { image: file => ({ type: 'image', file }) },
        Bot: { sendGroupMsg: deliver('group'), sendPrivateMsg: deliver('private') },
        fetch: async (url, options) => {
            const data = responses[requests.length];
            requests.push({ url, signal: options?.signal });
            if (data instanceof Error) throw data;
            return data instanceof Response ? data : { ok: true, json: async () => data };
        }
    });
    const load = async path => new vm.SourceTextModule(await fs.readFile(new URL(path, import.meta.url), 'utf8'), { context });
    const service = await load('../model/services/EpicService.js');
    const app = await load('../apps/Epic.js');
    const imports = {
        '../../../lib/plugins/plugin.js': class { constructor(options) { Object.assign(this, options); } },
        '../components/Config.js': { getConfig: () => ({ epicGames: config }) }
    };
    await app.link(name => {
        if (name === '../model/services/EpicService.js') return service;
        assert.ok(imports[name], name);
        return new vm.SyntheticModule(['default'], function () { this.setExport('default', imports[name]); }, { context });
    });
    await app.evaluate();
    const plugin = new app.namespace.EpicGamesPlugin();
    const event = { reply: async msg => replies.push(msg) };
    return { plugin, config, requests, replies, sent, logs, event };
}

test('manual query uses the new source and only includes currently claimable games', async () => {
    const h = await harness([primary(upcoming, null, { ...game, free_start_at: now + 1 },
        { ...game, free_end_at: now }, game)]);
    await h.plugin.getEpicGamesInfo(h.event);
    assert.equal(h.requests.length, 1);
    assert.equal(h.requests[0].url, 'https://60s.viki.moe/v2/epic');
    assert.ok(h.requests[0].signal instanceof AbortSignal);
    assert.equal(h.replies.length, 1);
    const [image, text] = h.replies[0];
    assert.equal(image.file, game.cover);
    assert.match(text, /本周游戏/);
    assert.match(text, /¥62\.00/);
    assert.match(text, /21:00/);
    assert.ok(text.includes(game.link));
});

test('empty, failed and invalid primary results fall back to current free official offers', async () => {
    for (const data of [primary(), primary(upcoming), new Error('offline'), new Response('bad json'),
        new Response('unavailable', { status: 503 }), { code: 500, data: [game] }, { data: {} }]) {
        const h = await harness([data, official(offer, { ...offer, price: { totalPrice: { discountPrice: 100 } } })]);
        await h.plugin.getEpicGamesInfo(h.event);
        assert.equal(h.requests.length, 2);
        assert.match(h.requests[1].url, /freeGamesPromotions/);
        assert.equal(h.replies.length, 1);
        assert.match(h.replies[0], /官方游戏/);
        assert.match(h.replies[0], /¥39\.90/);
        assert.match(h.replies[0], /00:00/);
        assert.match(h.replies[0], /store\.epicgames\.com\/zh-CN\/p\/official-game/);
        assert.doesNotMatch(h.replies[0], /undefined|Invalid Date/);
    }
});

test('upcoming-only results produce one manual notice and no scheduled broadcasts', async () => {
    const h = await harness([primary(upcoming), official(), primary(upcoming), official()]);
    await h.plugin.getEpicGamesInfo(h.event);
    assert.equal(h.replies.length, 1);
    assert.match(h.replies[0], /暂无/);
    await h.plugin.task.fnc();
    assert.equal(h.sent.length, 0);
});

test('Beijing date strings and formatted prices work without timestamps or numeric prices', async () => {
    const h = await harness([primary({
        ...game, cover: null, original_price: undefined, original_price_desc: '¥19.90',
        free_start_at: undefined, free_start: '2026/01/01 19:30:00',
        free_end_at: undefined, free_end: '2026/01/01 20:30:00'
    })]);
    await h.plugin.getEpicGamesInfo(h.event);
    assert.equal(h.replies.length, 1);
    assert.match(h.replies[0], /¥19\.90/);
    assert.match(h.replies[0], /20:30/);
});

test('no configured targets skip fetching and manual queries still work with pushing off', async () => {
    const h = await harness([primary(game)]);
    h.config.group_ids = [];
    h.config.private_ids = [];
    await h.plugin.task.fnc();
    assert.equal(h.requests.length, 0);
    h.config.isPush = false;
    await h.plugin.getEpicGamesInfo(h.event);
    assert.equal(h.replies[0][0].file, game.cover);
    assert.equal(h.sent.length, 0);
});

test('total failure never sends raw errors, character-by-character messages or scheduled notices', async () => {
    const error = new Error('https://private.example/api?token=secret');
    const h = await harness([error, error, error, error]);
    await h.plugin.getEpicGamesInfo(h.event);
    await h.plugin.task.fnc();
    assert.equal(h.replies.length, 1);
    assert.match(h.replies[0], /失败.*重试/);
    assert.equal(h.sent.length, 0);
    assert.doesNotMatch(JSON.stringify([h.replies, h.logs]), /secret|private|https?:|\/v2\/epic/);
});

test('scheduled delivery honors settings and waits for image fallback without blocking other targets', async () => {
    const h = await harness([primary(game)], async (id, msg) => {
        if (id === 789 && Array.isArray(msg)) return false;
        if (id === 123) throw new Error('https://private.example/token');
        return true;
    });
    assert.equal(h.plugin.task.cron, '0 0 12 * 1,2 5,0');
    h.config.isPush = false;
    await h.plugin.task.fnc();
    assert.equal(h.requests.length, 0);
    h.config.isPush = true;
    h.config.group_ids = [123, 789];
    await h.plugin.task.fnc();
    assert.equal(h.requests.length, 1);
    assert.equal(h.sent.filter(s => s.kind === 'private' && s.id === 456).length, 1);
    const group = h.sent.filter(s => s.id === 789);
    assert.equal(group.length, 2);
    assert.equal(group[0].msg[0].file, game.cover);
    assert.match(group[1].msg, /本周游戏/);
    assert.doesNotMatch(h.logs.join(' '), /private|token/);
});

test('missing covers and placeholder links use safe text and the public store page', async () => {
    const h = await harness([primary({ ...game, cover: '', link: upcoming.link,
        description: '游戏简介 https://private.example/api?token=secret' })]);
    await h.plugin.epicGamesCorn(h.event);
    assert.equal(h.sent.length, 2);
    for (const { msg } of h.sent) {
        assert.match(msg, /store\.epicgames\.com\/zh-CN\/free-games/);
        assert.doesNotMatch(msg, /secret|private|\[\]|undefined/);
    }
});
