
import RssService from '../model/services/RssService.js';
import Config from '../components/Config.js';
import _ from 'lodash';

export class Rss extends plugin {
    constructor() {
        super({
            name: 'RSS订阅',
            dsc: 'RSS订阅插件',
            event: 'message',
            priority: 5000,
            rule: [
                {
                    reg: '^#rss\\s*add\\s*.*$',
                    fnc: 'add',
                    permission: 'master'
                },
                {
                    reg: '^#rss\\s*cron\\s*.*$',
                    fnc: 'cron',
                    permission: 'master'
                },
                {
                    reg: '^#rss\\s*list$',
                    fnc: 'list',
                    permission: 'master'
                },
                {
                    reg: '^#rss\\s*del\\s*.*$',
                    fnc: 'del',
                    permission: 'master'
                },
                {
                    reg: '^#rss\\s*push$',
                    fnc: 'push',
                    permission: 'master'
                },
                {
                    reg: '^#rss\\s*强制推送$',
                    fnc: 'forcePush',
                    permission: 'master'
                },
                {
                    reg: '^#rss\\s*(开启|关闭)$',
                    fnc: 'switch',
                    permission: 'master'
                },
                {
                    reg: '^#rss\\s*(开启|关闭)文本推送$',
                    fnc: 'textSwitch',
                    permission: 'master'
                },
                {
                    reg: '^#rss\\s*(开启|关闭|重置)图片直发(?:\\s+.*)?$',
                    fnc: 'imageSwitch',
                    permission: 'master'
                },
                {
                    reg: '^#rss\\s*(开启|关闭)全局合并推送$',
                    fnc: 'globalMergeSwitch',
                    permission: 'master'
                },
                {
                    reg: '^#rss\\s*(开启|关闭)合并推送(?:\\s+.*)?$',
                    fnc: 'mergeSwitch',
                    permission: 'master'
                },
                {
                    reg: '^#rss\\s*(命令|帮助)$',
                    fnc: 'help'
                }
            ]
        });

        const rssConfig = Config.getConfig('config').rss || {};
        this.task = {
            name: 'RSS定时任务',
            cron: rssConfig.cron || '*/30 * * * *',
            fnc: () => {
                const cfg = Config.getConfig('config').rss || {};
                if (cfg.push !== false) { // 默认为true
                    return RssService.task();
                }
            },
            log: false
        };
    }


    /**
     * 设置RSS定时任务Cron表达式
     * #rss cron <cron>
     */
    async cron(e) {
        let msg = e.msg.replace(/^#rss\s*cron\s*/, '').trim();
        if (!msg) {
            await e.reply('请提供Cron表达式,例如:#rss cron */30 * * * *');
            return;
        }

        const config = Config.getConfig('config');
        const rssConfig = config.rss || {};
        rssConfig.cron = msg;

        Config.modify('config', 'rss', rssConfig);

        await e.reply(`RSS定时任务频率已更新为:${msg}\n注意:需要重启Bot才能生效`);
    }

    /**
     * 添加RSS订阅
     * #rss add <url> [name]
     */
    async add(e) {
        let msg = e.msg.replace(/^#rss\s*add\s*/, '').trim();
        // Support: url [name] [remark]
        let args = msg.split(/\s+/);
        let url = args[0];
        let name = args[1];
        let remark = args[2] || '';

        // Handle remarks with spaces
        if (args.length > 3) {
            remark = args.slice(2).join(' ');
        }

        if (!url) {
            await e.reply('请提供RSS URL,格式:#rss add <url> [name] [remark]');
            return;
        }

        // 验证URL
        if (!url.startsWith('http')) {
            await e.reply('URL必须以http或https开头');
            return;
        }

        const config = Config.getConfig('config');
        const list = config.rss.subscribe_list || [];

        // 检查重复
        if (list.some(item => item.url === url)) {
            await e.reply('该RSS源已存在');
            return;
        }

        if (!name) {
            await e.reply('正在获取RSS标题...');
            try {
                const feed = await RssService.fetchFeed(url);
                if (feed && feed.title) {
                    name = feed.title;
                } else {
                    name = '未命名RSS';
                }
            } catch (err) {
                name = '未命名RSS';
            }
        }

        const newItem = {
            url,
            name,
            merge_forward: false,
            group: [e.group_id || ''] // 默认添加到当前群,如果是私聊则为空
        };
        // 过滤空group
        if (!newItem.group[0]) newItem.group = [];

        list.push(newItem);

        // 更新配置
        const rssConfig = config.rss;
        rssConfig.subscribe_list = list;
        Config.modify('config', 'rss', rssConfig);

        await e.reply(`RSS订阅添加成功:${name}\n${url}`);
    }

    async list(e) {
        const config = Config.getConfig('config');
        const list = config.rss.subscribe_list || [];

        if (list.length === 0) {
            await e.reply('当前没有任何RSS订阅');
            return;
        }

        const direct = config.rss.direct_image === true;
        let msg = [
            `全局合并推送: ${config.rss.merge_forward === true ? '开启（优先于订阅开关）' : '关闭'}`,
            `全局图片直发: ${direct ? '开启' : '关闭'}`,
            '当前RSS订阅列表:'
        ];
        list.forEach((item, index) => {
            const mode = (item.direct_image ?? direct) === true ? '开启' : '关闭';
            msg.push(`${index + 1}. ${item.name}\n合并推送: ${item.merge_forward === true ? '开启' : '关闭'}\n图片直发: ${mode}${item.direct_image == null ? '（跟随全局）' : ''}`);
        });

        await e.reply(msg.join('\n'));
    }

    async del(e) {
        let msg = e.msg.replace(/^#rss\s*del\s*/, '').trim();
        if (!msg) {
            await e.reply('请指定要删除的订阅,支持序号或URL');
            return;
        }

        const config = Config.getConfig('config');
        let list = config.rss.subscribe_list || [];
        let index = -1;

        if (/^\d+$/.test(msg)) {
            index = parseInt(msg) - 1;
        } else {
            index = list.findIndex(item => item.url === msg);
        }

        if (index < 0 || index >= list.length) {
            await e.reply('未找到指定RSS订阅');
            return;
        }

        const deleted = list.splice(index, 1);
        const rssConfig = config.rss;
        rssConfig.subscribe_list = list;
        Config.modify('config', 'rss', rssConfig);

        await e.reply(`RSS订阅已删除:${deleted[0].name}`);
    }

    async push(e) {
        await e.reply('开始执行RSS检查...');
        const res = await RssService.task();
        await e.reply(`RSS检查完成\n共检查 ${res.total} 个订阅\n推送 ${res.pushed} 条新内容`);
    }

    async forcePush(e) {
        await e.reply('开始执行RSS强制推送 (推送每个源的前3条)...');
        const res = await RssService.task(true);
        await e.reply(`RSS强制推送完成\n共检查 ${res.total} 个订阅\n共强制推送 ${res.pushed} 条内容`);
    }

    async switch(e) {
        let isClose = e.msg.includes('关闭');
        const config = Config.getConfig('config');
        const rssConfig = config.rss || {};

        rssConfig.push = !isClose;
        Config.modify('config', 'rss', rssConfig);

        await e.reply(`RSS推送已${isClose ? '关闭' : '开启'}`);
    }

    async textSwitch(e) {
        let isClose = e.msg.includes('关闭');
        const config = Config.getConfig('config');
        const rssConfig = config.rss || {};

        rssConfig.text_push = !isClose;
        Config.modify('config', 'rss', rssConfig);

        await e.reply(`RSS文本推送已${isClose ? '关闭：仅发送图片，图片失败时不发送文字。' : '开启：文字放在图片后并引用图片，图片失败时允许文本回退。'}`);
    }

    async globalMergeSwitch(e) {
        const enabled = e.msg.includes('开启');
        const rssConfig = Config.getConfig('config').rss || {};
        Config.modify('config', 'rss', { ...rssConfig, merge_forward: enabled });
        await e.reply(`RSS全局合并推送已${enabled ? '开启：同一次检查的所有订阅按目标群合并，单条也合并。' : '关闭：恢复各订阅自己的推送设置。'}\n下次检查生效，无需重启。`);
    }

    async imageSwitch(e) {
        const match = e.msg.trim().match(/^#rss\s*(开启|关闭|重置)图片直发(?:\s+(.+))?$/);
        if (!match) return;
        const target = match[2]?.trim();
        const enabled = match[1] === '开启';
        if (!target) {
            if (match[1] === '重置') {
                await e.reply('请指定要恢复跟随全局的订阅，例如 #rss 重置图片直发 1');
                return;
            }
            const rssConfig = Config.getConfig('config').rss || {};
            Config.modify('config', 'rss', { ...rssConfig, direct_image: enabled });
            await e.reply(`RSS全局图片直发已${enabled ? '开启，直接发送原图' : '关闭，恢复图文卡片'}。单独设置的订阅不受影响，下次检查生效。`);
            return;
        }
        const reset = match[1] === '重置';
        const selected = await this.setSubscriptionSwitch(e, target, 'direct_image', reset ? undefined : enabled);
        if (selected) await e.reply(`${selected.name} 图片直发已${reset ? '恢复跟随全局' : match[1]}，下次检查生效。`);
    }

    async mergeSwitch(e) {
        const match = e.msg.match(/^#rss\s*(开启|关闭)合并推送(?:\s+(.+))?$/);
        const target = match?.[2]?.trim();
        if (!target) {
            await e.reply('请指定订阅序号、名称或 URL，例如：#rss 开启合并推送 Steam史低');
            return;
        }
        const enabled = match[1] === '开启';
        const selected = await this.setSubscriptionSwitch(e, target, 'merge_forward', enabled);
        if (selected) await e.reply(`${selected.name} 合并推送已${enabled ? '开启（单条内容也合并发送）' : '关闭'}，下次推送生效。`);
    }

    async setSubscriptionSwitch(e, target, key, enabled) {
        const rssConfig = Config.getConfig('config').rss || {};
        const list = rssConfig.subscribe_list || [];
        const matches = /^\d+$/.test(target)
            ? list.filter((item, index) => index === Number(target) - 1)
            : list.filter(item => item.url === target || item.name === target);
        if (matches.length !== 1) {
            await e.reply(matches.length ? '订阅名称重复，请使用序号或 URL 指定。' : '未找到指定RSS订阅，请先使用 #rss list 查看列表。');
            return;
        }
        const selected = matches[0];
        const updated = { ...selected, [key]: enabled };
        if (enabled === undefined) delete updated[key];
        Config.modify('config', 'rss', {
            ...rssConfig,
            subscribe_list: list.map(item => item === selected ? updated : item)
        });
        return selected;
    }

    async help(e) {
        let msg = [
            '【RSS订阅命令说明】',
            '#rss cron <cron> : 设置检查更新频率',
            '#rss add <URL> [名称] : 添加订阅',
            '#rss list : 查看订阅列表',
            '#rss del <序号/URL> : 删除订阅',
            '#rss 开启全局合并推送 : 同一次检查中所有订阅按目标群合并',
            '#rss 关闭全局合并推送 : 恢复各订阅自己的推送设置',
            '#rss 开启合并推送 <序号/名称/URL> : 按订阅合并发送，单条也合并',
            '#rss 关闭合并推送 <序号/名称/URL> : 恢复逐条发送',
            '#rss push : 手动触发更新检查',
            '#rss 强制推送 : 强制触发最近内容推送',
            '#rss 开启/关闭 : 开启或关闭RSS推送',
            '#rss 开启/关闭图片直发 [序号/名称/URL]  直接发送原图或恢复卡片，省略订阅时设置全局默认值',
            '#rss 重置图片直发 <序号/名称/URL>  让该订阅重新跟随全局',
            '#rss 开启/关闭文本推送 : 控制图片后的引用文字及图片失败后的文本回退',
            '#rss 帮助 : 查看此说明'
        ];
        await e.reply(msg.join('\n'));
    }
}
