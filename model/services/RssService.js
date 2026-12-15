
import Parser from 'rss-parser';

import Config from '../../components/Config.js';
import Data from '../../components/Data.js';
import moment from 'moment';
import _ from 'lodash';
import { RssHistory } from '../sqlite3/RssDb.js';
import Render from '../../components/lib/Render.js';
import { createRequire } from 'node:module';

const cheerio = createRequire(import.meta.url)('cheerio');
const MERGE_BATCH_SIZE = 5;
const MERGE_INTERVAL_MS = 10000;

const parser = new Parser({
    headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36'
    }
});

/**
 * RSS 订阅服务类
 * 负责 RSS 订阅的获取、解析、推送等功能
 */
class RssService {
    constructor() {
        this.taskRunning = false;
    }

    normalizeLink(link) {
        if (!_.isString(link)) return '';

        const raw = link.trim();
        if (!raw) return '';

        if (!/^https?:\/\//i.test(raw)) {
            return raw;
        }

        try {
            const urlObj = new URL(raw);
            urlObj.hash = '';

            const trackingParams = [
                'utm_source',
                'utm_medium',
                'utm_campaign',
                'utm_term',
                'utm_content',
                'spm',
                'from',
                'source'
            ];

            trackingParams.forEach(param => urlObj.searchParams.delete(param));
            return urlObj.toString().replace(/\/$/, '');
        } catch (error) {
            return raw;
        }
    }

    getItemId(item = {}) {
        const linkId = this.normalizeLink(item.link);
        if (linkId) return `link:${linkId}`;

        const guid = _.toString(item.guid || '').trim();
        if (guid) return `guid:${guid}`;

        const title = _.toString(item.title || '').trim();
        if (title) {
            const pubDate = _.toString(item.pubDate || item.isoDate || '').trim();
            return pubDate ? `title:${title}|date:${pubDate}` : `title:${title}`;
        }

        return '';
    }

    /**
     * 获取 RSS 配置信息
     * @returns {Object} RSS 配置对象
     */
    get config() {
        return Config.getConfig('config').rss || {};
    }

    /**
     * 获取所有订阅源列表
     * @returns {Promise<Array>} 订阅源列表,包含 rsshubUrls
     */
    async getFeeds() {
        const list = this.config.subscribe_list || [];
        const rsshubUrls = this.config.rsshub_url || ['https://rsshub.app'];

        return list.map(item => {
            return { ...item, rsshubUrls };
        });
    }

    /**
     * 获取单个订阅源的内容
     * 支持 RSSHub 多实例自动切换
     * @param {Object} item - 订阅源配置项
     * @returns {Promise<Object|null>} 解析后的 feed 对象,失败返回 null
     */
    async fetchFeed(item) {
        let url = item.url;
        const rsshubUrls = item.rsshubUrls || ['https://rsshub.app'];

        // 如果是 RSSHub URL,尝试使用多个实例
        if (url.includes('${rsshub_url}')) {
            for (const baseUrl of rsshubUrls) {
                const targetUrl = url.replace('${rsshub_url}', baseUrl);
                try {
                    const feed = await parser.parseURL(targetUrl);
                    if (feed) return feed;
                } catch {
                    logger.warn('[RSS] RSSHub 实例获取失败');
                    continue;
                }
            }
            logger.error('[RSS] 所有 RSSHub 实例均失败');
            return null;
        } else {
            // 普通 RSS URL
            try {
                return await parser.parseURL(url);
            } catch {
                logger.error('[RSS] 获取订阅内容失败');
                return null;
            }
        }
    }

    /**
     * 检查订阅源中的新条目
     * @param {Object} feed - 订阅源对象
     * @param {string} localId - 订阅源的唯一标识(通常是 URL)
     * @returns {Promise<Array>} 新条目列表
     */
    async checkNewItems(feed, localId) {
        if (!feed || !feed.items || feed.items.length === 0) return [];

        // 检查是否首次处理此订阅
        const count = RssHistory.count(localId);

        if (count === 0) {
            // 首次订阅:将当前所有条目保存到历史记录,防止推送旧内容
            const bulkData = feed.items.map(item => ({
                feedUrl: localId,
                guid: this.getItemId(item),
                title: item.title
            })).filter(item => item.guid);
            if (bulkData.length > 0) {
                RssHistory.bulkCreate(bulkData);
            }
            return [];
        }

        const newItems = [];
        const seenIds = new Set(); // 用于去重

        // 对比数据库检查每个条目
        for (const item of feed.items) {
            const id = this.getItemId(item);
            if (!id) continue;

            // 跳过已处理的 ID(防止同一次检查中的重复)
            if (seenIds.has(id)) continue;
            seenIds.add(id);

            // 检查数据库中是否存在此条目
            const exists = RssHistory.findOne(localId, id);

            if (!exists) {
                newItems.push(item);
            }
        }

        // 反转数组,按时间顺序推送(从旧到新)
        return newItems.reverse();
    }

    /**
     * 记录已处理的条目到数据库
     * @param {string} localId - 订阅源的唯一标识
     * @param {Object} item - 条目对象
     */
    async recordItem(localId, item) {
        const id = this.getItemId(item);
        if (!id) return;
        RssHistory.create({
            feedUrl: localId,
            guid: id,
            title: item.title
        });
    }

    /**
     * RSS 订阅检查任务(定时任务入口)
     * @param {boolean} force - 是否强制推送(忽略历史记录)
     * @returns {Promise<Object>} 返回统计信息 { total: 订阅总数, pushed: 推送条数 }
     */
    async task(force = false) {
        if (this.taskRunning) {
            logger.warn(`[RSS] 上一次任务仍在执行,跳过本次检查(强制=${force})`);
            return { total: 0, pushed: 0, skipped: true };
        }

        this.taskRunning = true;
        try {
            const feeds = await this.getFeeds();
            if (!feeds.length) return { total: 0, pushed: 0 };

            logger.info(`[RSS] 开始检查 ${feeds.length} 个订阅 (强制=${force})...`);
            let pushedCount = 0;
            const mergeAll = this.config.merge_forward === true;
            const pending = [];

            for (const sub of feeds) {
                const feed = await this.fetchFeed(sub);
                if (!feed) continue;

                let newItems = [];
                if (force) {
                    // 强制模式:获取最近 3 条(避免过多刷屏)
                    newItems = feed.items.slice(0, 3).reverse();
                } else {
                    // 正常模式:检查新条目
                    newItems = await this.checkNewItems(feed, sub.url);
                }

                if (newItems.length > 0) {
                    logger.info(`[RSS] 正在推送 ${sub.name} 的 ${newItems.length} 条更新`);
                    if (mergeAll || sub.merge_forward === true) {
                        const entries = newItems.map(item => ({ sub, feed, item }));
                        if (mergeAll) pending.push(...entries);
                        else pushedCount += await this.pushMergedBatches(entries, force);
                        continue;
                    }
                    for (const item of newItems) {
                        if (!await this.broadcast(sub, feed, item)) continue;
                        pushedCount++;
                        if (!force) await this.recordItem(sub.url, item);
                    }
                }
            }
            if (mergeAll) pushedCount += await this.pushMergedBatches(pending, force);
            return { total: feeds.length, pushed: pushedCount };
        } finally {
            this.taskRunning = false;
        }
    }

    /**
     * 通知管理员推送失败
     * @param {Object} sub - 订阅源配置
     * @param {string} groupId - 群组 ID
     * @param {Error} error - 错误对象
     */
    async notifyOwnerFailure(sub, groupId, error) {
        // 检查是否启用失败通知
        if (!this.config.notify_owner) return;

        const notifyList = Config.masterQQ || [];
        const msg = `[RSS 推送失败]\n订阅: ${sub.name}\n群组: ${groupId}\n错误: ${error.message}`;

        for (const userId of notifyList) {
            await Bot.pickFriend(userId).sendMsg(msg)
                .catch(() => logger.error('[RSS] 通知管理员失败'));
        }
    }

    /**
     * 广播推送到所有目标群组
     * @param {Object} sub - 订阅源配置
     * @param {Object} feed - 订阅源对象
     * @param {Object} item - 条目对象
     * @returns {Promise<boolean>} 是否至少有一个群组推送成功
     */
    async broadcast(sub, feed, item) {
        const targetGroups = (Array.isArray(sub.group) && sub.group.length > 0)
            ? sub.group
            : (this.config.default_group || []);
        const groups = _.uniq(targetGroups.map(groupId => `${groupId}`.trim()).filter(Boolean));
        if (!groups.length) return false;

        const textEnabled = this.config.text_push !== false;
        const { img, text } = await this.prepareMessage(sub, feed, item);
        if (!img && !textEnabled) return false;

        let anySuccess = false;
        for (const groupId of groups) {
            let imageSent = false;
            if (img) {
                try {
                    const result = await Bot.sendGroupMsg(groupId, img);
                    if (result === false || result === null) throw new Error('图片发送失败');
                    imageSent = true;
                    anySuccess = true;

                    // 已送达的图片不因后续引用文字失败而重发。
                    if (textEnabled && result?.message_id) {
                        const reply = await Bot.sendGroupMsg(groupId, [
                            { type: 'reply', id: result.message_id, text: '[图片]' }, text
                        ]);
                        if (reply === false || reply === null) throw new Error('引用文字发送失败');
                    } else if (textEnabled) {
                        logger.warn('[RSS] 图片已发送，但发送接口未返回消息 ID，跳过引用文字');
                    }
                } catch {
                    const reason = imageSent ? '图片已发送，引用文字发送失败' : '图片发送失败';
                    logger.error(`[RSS] ${reason}`);
                    if (imageSent || !textEnabled) await this.notifyOwnerFailure(sub, groupId, new Error(reason));
                }
            }
            if (!imageSent && textEnabled) {
                try {
                    const result = await Bot.sendGroupMsg(groupId, text);
                    if (result === false || result === null) throw new Error('文本发送失败');
                    anySuccess = true;
                } catch {
                    logger.error('[RSS] 文本发送失败');
                    await this.notifyOwnerFailure(sub, groupId, new Error('文本发送失败'));
                }
            }
            await Data.sleep(1000);
        }
        return anySuccess;
    }

    /** 同一订阅本轮更新合并转发，即使只有一条也不退回普通消息。 */
    async broadcastMerged(sub, feed, items) {
        const successful = await this.broadcastMergedEntries(items.map(item => ({ sub, feed, item })));
        return successful.size > 0;
    }

    /** 两种合并模式都按实际送达的条目计数，避免把跳过的无图条目写入历史。 */
    async pushMergedBatches(entries, force) {
        let count = 0;
        for (const batch of _.chunk(entries, MERGE_BATCH_SIZE)) {
            const successful = await this.broadcastMergedEntries(batch);
            count += successful.size;
            if (!force) {
                for (const { sub, item } of successful) await this.recordItem(sub.url, item);
            }
        }
        return count;
    }

    /** 按目标群合并本轮条目，返回至少在一个目标群发送成功的条目。 */
    async broadcastMergedEntries(entries) {
        const byGroup = new Map();
        const prepared = new Map();
        const successful = new Set();
        const textEnabled = this.config.text_push !== false;
        for (const entry of entries) {
            const { sub, feed, item } = entry;
            const targets = Array.isArray(sub.group) && sub.group.length
                ? sub.group : (this.config.default_group || []);
            const groups = _.uniq(targets.map(id => `${id}`.trim()).filter(Boolean));
            if (!groups.length) continue;
            const message = await this.prepareMessage(sub, feed, item);
            if (message.direct && !message.img && !textEnabled) continue;
            prepared.set(entry, message);
            for (const groupId of groups) {
                if (!byGroup.has(groupId)) byGroup.set(groupId, []);
                byGroup.get(groupId).push(entry);
            }
        }

        for (const [groupId, groupEntries] of byGroup) {
            // 任一条无法发送时保留该群整批内容，不把漏发条目标记为成功。
            if (!textEnabled && groupEntries.some(entry => !prepared.get(entry).img)) {
                logger.warn(`[RSS] 群 ${groupId} 合并内容渲染失败且文本推送已关闭，保留待重试`);
                continue;
            }
            const send = async textOnly => {
                const group = Bot.pickGroup?.(groupId);
                const nodes = [];
                const textNodes = [];
                const time = Math.floor(Date.now() / 1000);
                for (const entry of groupEntries) {
                    const { text, img } = prepared.get(entry);
                    const sender = {
                        user_id: group?.bot?.uin || Bot.uin,
                        nickname: entry.sub.name || entry.feed.title || 'RSS订阅'
                    };
                    if (!textOnly && img) {
                        // 显式设置节点序号，供末尾文字引用对应图片节点。
                        const source = { user_id: sender.user_id, time, seq: nodes.length + 1, rand: 0 };
                        nodes.push({ ...sender, ...source, message: img });
                        if (textEnabled) {
                            textNodes.push({ ...sender, message: [
                                { type: 'quote', ...source, message: '[图片]' }, text
                            ] });
                        }
                    } else {
                        textNodes.push({ ...sender, message: text });
                    }
                }
                const imageCount = nodes.length;
                nodes.push(...textNodes.map((node, index) => ({
                    ...node, time, seq: imageCount + index + 1, rand: 0
                })));
                const forward = group?.makeForwardMsg
                    ? await group.makeForwardMsg(nodes)
                    : await Bot.makeForwardMsg(nodes);
                if (!forward) throw new Error('构造合并消息失败');
                const result = await Bot.sendGroupMsg(groupId, forward);
                if (result === false || result === null) throw new Error('合并消息发送失败');
            };
            let failure;
            try {
                await send(false);
            } catch (error) {
                failure = error;
                if (textEnabled && groupEntries.some(entry => prepared.get(entry).img)) {
                    try {
                        await Data.sleep(MERGE_INTERVAL_MS);
                        await send(true);
                        failure = null;
                    } catch (fallbackError) {
                        failure = fallbackError;
                    }
                }
            }
            if (failure) {
                logger.error('[RSS] 本批合并推送失败，未成功条目保留待下次检查重试');
                const subs = new Set(groupEntries.map(entry => entry.sub));
                for (const sub of subs) await this.notifyOwnerFailure(sub, groupId, new Error('本批合并消息发送失败，保留待重试'));
            } else {
                for (const entry of groupEntries) successful.add(entry);
            }
            await Data.sleep(MERGE_INTERVAL_MS);
        }
        return successful;
    }

    /** 原图和卡片走相同的发送流程，一条更新的所有图片共用一次文字引用。 */
    async prepareMessage(sub, feed, item) {
        const text = `【RSS推送】${sub.name}\n${item.title || ''}\n${item.link || ''}`;
        const direct = (sub.direct_image ?? this.config.direct_image) === true;
        if (!direct) return { text, direct, img: await this.render(sub, feed, item) };

        try {
            const content = [item['content:encoded'], item.content, item.summary].filter(Boolean).join('\n');
            const $ = cheerio.load(content || item.contentSnippet || '');
            const images = this.extractImages($, item.link || feed.link || sub.url, item.enclosure);
            const segments = images.map(url => segment.image(url));
            return { text, direct, img: segments.length > 1 ? segments : segments[0] };
        } catch {
            logger.warn('[RSS] 直发图片处理失败');
            return { text, direct, img: null };
        }
    }

    /** 按正文顺序提取图片和视频封面，解析相对路径后去重。 */
    extractImages($, baseUrl, enclosure) {
        const images = new Set();
        const proxy = this.config.proxyApi;
        const add = value => {
            if (typeof value !== 'string' || !value.trim() || images.size >= 100) return false;
            let src = value.trim();
            if (src.startsWith('//')) src = 'https:' + src;
            try {
                const url = /^https?:\/\//i.test(src) ? new URL(src) : new URL(src, baseUrl);
                if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return false;
                src = url.href;
            } catch {
                return false;
            }
            if (proxy?.enabled && proxy.url) {
                src = proxy.url.includes('{{url}}')
                    ? proxy.url.replace('{{url}}', encodeURIComponent(src)) : proxy.url + src;
            }
            images.add(src);
            return true;
        };

        $('img, video').each((i, el) => {
            if (images.size >= 100) return false;
            const attrs = el.tagName === 'video' ? ['poster']
                : ['src', 'data-src', 'data-original', 'data-actualsrc', 'data-lazy-src'];
            attrs.some(attr => add($(el).attr(attr)));
        });
        if (/^image\//i.test(enclosure?.type)) add(enclosure.url);
        return [...images];
    }

    /**
     * 渲染 RSS 条目为图片
     * @param {Object} sub - 订阅源配置
     * @param {Object} feed - 订阅源对象
     * @param {Object} item - 条目对象
     * @returns {Promise<Buffer|null>} 图片 Buffer,失败返回 null
     */
    async render(sub, feed, item) {
        try {
            const rawContent = item.content || item.summary || item.contentSnippet || '';
            const $ = cheerio.load(rawContent);
            const images = this.extractImages($, item.link || sub.url);

            // 2. 删除所有图片和视频标签,因为我们已经提取并准备单独显示
            $('img, video').remove();

            // 3. 清理空标签 (递归删除没有文本且没有子标签的内容)
            $(':empty').remove();
            // 针对只包含空白字符的标签进一步清理
            $('*').each((i, el) => {
                if ($(el).is('p, div, span') && $(el).text().trim() === '' && $(el).children().length === 0) {
                    $(el).remove();
                }
            });

            // 获取处理后的 HTML 内容并压缩多余空行
            let content = $.html('body').replace(/^<body>|<\/body>$/g, '').trim();
            content = content.replace(/\n\s*\n/g, '\n');

            // 准备模板数据
            const data = {
                subName: sub.name,
                pubDate: item.pubDate ? moment(item.pubDate).format('YYYY-MM-DD HH:mm:ss') : '',
                title: item.title,
                content: content,
                images: images,
                link: item.link,
                background: this.config.background || 'https://api.armoe.cn/acg/random',
                seed: Math.random() // 用于避免缓存并增加随机性
            };

            // 使用模板引擎渲染
            return await Render.render('html/rss/rss', {
                ...data,
                copyright: '',
                waitTime: 6000,
                pageGotoParams: {
                    waitUntil: 'networkidle2'
                }
            });
        } catch {
            logger.error('[RSS] 图文卡片渲染失败');
            return null;
        }
    }
}

export default new RssService();
