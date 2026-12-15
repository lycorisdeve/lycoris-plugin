import plugin from "../../../lib/plugins/plugin.js";
import Config from "../components/Config.js";
import epicGamesMsg from "../model/services/EpicService.js";

/*
 * @description: epic免费游戏推送
 * @author: lycoris
 * @date: undefined
 */
// 封面发送失败时保留领取信息，单个目标失败不影响其他群和私聊。
async function sendGame(send, msg) {
  const text = msg.at(-1).trim();
  for (const content of msg.length > 1 ? [msg, text] : [text]) {
    try {
      const result = await send(content);
      if (result !== false && result !== null) return true;
    } catch {
      // 适配器异常可能包含请求地址，统一使用简短提示。
    }
  }
  logger.error("[Epic] 限免游戏消息发送失败");
  return false;
}

export class EpicGamesPlugin extends plugin {
  constructor() {
    super({
      /** 功能名称 */
      name: "Epic免费游戏信息",
      /** 功能描述 */
      dsc: "获取Epic免费游戏信息,并定时推送",
      /** https://oicqjs.github.io/oicq/#events */
      event: "message",
      /** 优先级,数字越小等级越高 */
      priority: 1200,
      rule: [
        {
          /** 命令正则匹配 */
          reg: "^#epic$",
          /** 执行方法 */
          fnc: "getEpicGamesInfo",
        },
        // 强制推送
        {
            reg: "^#epic强制推送$",
            fnc: "epicGamesCorn",
        }
      ],
    });
    const { schedule } = Config.getConfig("config").epicGames;
    this.task = {
      name: "epic定时推送",
      fnc: () => this.epicGamesCorn(),
      cron: `${schedule.second} ${schedule.minute} ${schedule.hour} * ${schedule.month || "*"} ${schedule.dayOfWeek}`,
    };
  }

  async epicGamesCorn(e) {
    const { isPush, group_ids, private_ids } = Config.getConfig("config").epicGames;
    if (!isPush) return false;

    const targets = [];
    if (Array.isArray(group_ids)) {
      for (const id of group_ids) targets.push(msg => Bot.sendGroupMsg(id, msg));
    }
    if (Array.isArray(private_ids)) {
      for (const id of private_ids) targets.push(msg => Bot.sendPrivateMsg(id, msg));
    }
    if (!targets.length) return false;

    const msgs = await epicGamesMsg();
    if (!Array.isArray(msgs)) {
      if (e?.reply) await e.reply(msgs);
      return false;
    }
    for (const send of targets) {
      for (const msg of msgs) await sendGame(send, msg);
    }
  }

  async getEpicGamesInfo(e) {
    const msgs = await epicGamesMsg();
    if (!Array.isArray(msgs)) return e.reply(msgs);
    for (const msg of msgs) {
      await sendGame(content => e.reply(content), msg);
    }
  }
}
