/*
 * @description: 
 * @author: 名字
 * @date: Do not edit
 */

const CURRENT_GAMES_URL = 'https://60s.viki.moe/v2/epic';
const EPIC_URL = 'https://store-site-backend-static.ak.epicgames.com/freeGamesPromotions?locale=zh-CN&country=CN&allowCountries=CN';
const STORE_PAGE = 'https://store.epicgames.com/zh-CN/free-games';

function plain(value) {
    return typeof value === 'string' ? value.replace(/(?:https?:)?\/\/\S+/gi, '').trim() : '';
}

// 新源的时间戳为毫秒，备用时间字符串使用北京时间。
function localTime(stamp, text) {
    if (Number.isFinite(stamp)) return stamp;
    if (typeof text !== 'string') return NaN;
    return Date.parse(text.replaceAll('/', '-').replace(' ', 'T') + '+08:00');
}

function currentGames(body) {
    if (body?.code !== 200 || !Array.isArray(body.data)) return null;
    if (body.data.length && !body.data.some(game => typeof game?.is_free_now === 'boolean' && plain(game.title))) return null;
    const now = Date.now();
    const games = [];
    for (const game of body.data) {
        if (game?.is_free_now !== true || !plain(game.title)) continue;
        const start = localTime(game.free_start_at, game.free_start);
        const end = localTime(game.free_end_at, game.free_end);
        if (start > now || end <= now) continue;
        games.push({
            title: game.title, cover: game.cover, seller: game.seller, description: game.description,
            price: game.original_price ?? Number(plain(game.original_price_desc).replace(/^[¥￥]/, '') || NaN),
            end, link: game.link
        });
    }
    return games;
}

function officialGames(body) {
    const elements = body?.data?.Catalog?.searchStore?.elements;
    if (!Array.isArray(elements)) return null;
    const games = [];
    const now = Date.now();
    for (const game of elements) {
        const price = game?.price?.totalPrice;
        const groups = game?.promotions?.promotionalOffers;
        if (!plain(game?.title) || price?.discountPrice !== 0 || !Array.isArray(groups)) continue;
        const offer = groups.flatMap(group => group?.promotionalOffers || []).find(item =>
            Date.parse(item?.endDate) > now && (!item.startDate || Date.parse(item.startDate) <= now));
        if (!offer) continue;

        const slug = game.offerMappings?.find(item => item?.pageType === 'productHome')?.pageSlug
            || game.catalogNs?.mappings?.find(item => item?.pageType === 'productHome')?.pageSlug
            || game.customAttributes?.find(item => item?.key?.includes('productSlug'))?.value
            || game.productSlug;
        const cover = game.keyImages?.find(image => image?.url &&
            ['Thumbnail', 'VaultOpened', 'DieselStoreFrontWide', 'OfferImageWide', 'OfferImageTall'].includes(image.type));
        games.push({
            title: game.title, cover: cover?.url, seller: game.seller?.name, description: game.description,
            price: Number.isFinite(price.originalPrice) ? price.originalPrice / 100 : null,
            end: Date.parse(offer.endDate),
            link: game.url || (slug && `https://store.epicgames.com/zh-CN/p/${slug}`)
        });
    }
    return games;
}

function gameMessage(game) {
    // 仅展示商城商品地址，未揭晓的游戏可能返回占位符 []。
    const link = typeof game.link === 'string' && game.link.match(/^https:\/\/store\.epicgames\.com\/(?:store\/)?(?:[a-z]{2}(?:-[a-z]{2})?\/)?(?:p|bundles)\/[\w-]+/i)?.[0];
    const end = Number.isFinite(game.end) && new Date(game.end).toLocaleString('zh-CN', {
        timeZone: 'Asia/Shanghai', hour12: false, year: 'numeric', month: '2-digit',
        day: '2-digit', hour: '2-digit', minute: '2-digit'
    });
    const seller = plain(game.seller);
    const description = plain(game.description);
    const text = [
        `【Epic 限免】${plain(game.title)}`,
        Number.isFinite(game.price) && `原价 ¥${game.price.toFixed(2)}`,
        end && `领取截止 ${end}（北京时间）`,
        seller && `发行商 ${seller}`,
        description,
        link || STORE_PAGE
    ].filter(Boolean).join('\n');
    if (typeof game.cover === 'string' && /^https?:\/\/\S+$/i.test(game.cover)) {
        try {
            return [segment.image(game.cover), '\n' + text];
        } catch {
            logger.warn('[Epic] 封面处理失败，改用文字发送');
        }
    }
    return [text];
}

/** 优先使用新源，无可领游戏时查官方源。提示语只用于手动查询。 */
async function epicGamesMsg() {
    let checked = false;
    for (const [url, parse] of [[CURRENT_GAMES_URL, currentGames], [EPIC_URL, officialGames]]) {
        try {
            const response = await fetch(url, { signal: AbortSignal.timeout(8000) });
            if (!response.ok) {
                await response.body?.cancel();
                continue;
            }
            const games = parse(await response.json());
            if (!games) continue;
            if (games.length) return games.map(gameMessage);
            checked = true;
        } catch {
            logger.warn('[Epic] 获取游戏列表失败');
        }
    }
    if (checked) return 'Epic 暂无可领取的限免游戏。';
    logger.error('[Epic] 暂时无法获取限免游戏信息');
    return 'Epic 限免游戏查询失败，请稍后重试。';
}

export default epicGamesMsg;
