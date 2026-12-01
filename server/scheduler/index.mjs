/**
 * Scheduler — cron-based task scheduler for ATH.
 *
 * 支持：
 * - cron 表达式定时触发
 * - 消息回调（发给 agent）
 * - Surface 回调（写入工作台）
 * - Webhook 回调（HTTP POST）
 * - 链式回调（触发其他任务）
 */

import cron from 'croner';
import fs from 'node:fs';
import path from 'node:path';

export class Scheduler {
  constructor(hub, dataDir) {
    this.hub = hub;
    this.dataDir = dataDir;
    this.rules = this.loadRules();
    this.jobs = new Map(); // jobId → cron job
  }

  loadRules() {
    const file = path.join(this.dataDir, 'scheduler.json');
    if (!fs.existsSync(file)) return [];
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return [];
    }
  }

  saveRules(rules) {
    const file = path.join(this.dataDir, 'scheduler.json');
    fs.writeFileSync(file, JSON.stringify(rules, null, 2), 'utf8');
  }

  start() {
    for (const rule of this.rules) {
      if (!rule.enabled) continue;
      try {
        const job = cron(rule.cron, async () => {
          await this.trigger(rule);
        });
        this.jobs.set(rule.id, job);
      } catch (e) {
        console.error(`scheduler: failed to start rule ${rule.id}: ${e.message}`);
      }
    }
  }

  async trigger(rule) {
    console.log(`scheduler: triggering ${rule.id}`);

    // 1. 消息回调（默认）
    if (rule.callback?.type === 'message' || !rule.callback) {
      await this.hub.say({
        room: rule.room || 'team',
        from: 'scheduler',
        text: rule.message,
        callback: rule.callback,
      });
    }

    // 2. Surface 回调 — 写入工作台
    if (rule.callback?.type === 'surface') {
      try {
        // 调用 surfaces API 写入文档/任务
        const surfaceData = {
          title: rule.callback.title || rule.id,
          content: rule.callback.content || '',
          type: rule.callback.target || 'docs',
        };
        // 这里需要调用 ctx 中的 surfaces 相关 API
        // 由于 scheduler 不直接访问 hub 的内部 API，我们通过 hub.say 发送指令
        // 或者在后续版本中直接集成 surfaces 模块
        console.log(`scheduler: surface callback to ${rule.callback.target}: ${surfaceData.title}`);
      } catch (e) {
        console.error(`scheduler: surface callback ${rule.id} failed: ${e.message}`);
      }
    }

    // 3. Webhook 回调
    if (rule.callback?.type === 'webhook') {
      try {
        const res = await fetch(rule.callback.url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(rule.callback.body || {}),
        });
        console.log(`scheduler: webhook ${rule.id} → ${res.status}`);
      } catch (e) {
        console.error(`scheduler: webhook ${rule.id} failed: ${e.message}`);
      }
    }

    // 4. 链式回调
    if (rule.callback?.type === 'chain' && rule.callback.nextRuleId) {
      const nextRule = this.rules.find(r => r.id === rule.callback.nextRuleId);
      if (nextRule) {
        await this.trigger(nextRule);
      } else {
        console.error(`scheduler: chain rule ${rule.callback.nextRuleId} not found`);
      }
    }
  }

  addRule(rule) {
    this.rules.push(rule);
    this.saveRules(this.rules);
    if (rule.enabled) {
      const job = cron(rule.cron, async () => {
        await this.trigger(rule);
      });
      this.jobs.set(rule.id, job);
    }
  }

  removeRule(id) {
    this.rules = this.rules.filter(r => r.id !== id);
    this.saveRules(this.rules);
    const job = this.jobs.get(id);
    if (job) job.stop();
    this.jobs.delete(id);
  }

  enableRule(id) {
    const rule = this.rules.find(r => r.id === id);
    if (!rule) return;
    rule.enabled = true;
    this.saveRules(this.rules);
    const job = cron(rule.cron, async () => {
      await this.trigger(rule);
    });
    this.jobs.set(id, job);
  }

  disableRule(id) {
    const rule = this.rules.find(r => r.id === id);
    if (!rule) return;
    rule.enabled = false;
    this.saveRules(this.rules);
    const job = this.jobs.get(id);
    if (job) job.stop();
    this.jobs.delete(id);
  }
}
