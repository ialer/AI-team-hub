/**
 * Workspace Manager — 每个 agent 的隔离工作区。
 *
 * 设计原则：
 * 1. 每个 agent 有独立的 private 目录
 * 2. shared/ 目录所有 agent 可读写
 * 3. 路径转换：agent 使用相对路径 → 实际绝对路径
 * 4. 无向后兼容：connector 必须传入 agentId
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * 确保工作区结构存在
 * @param {string} agentId - agent 标识
 * @returns {{private: string, shared: string, resolve: function, sharedResolve: function}}
 */
export function ensure(agentId) {
  const privateDir = path.join(ROOT, 'workspace', agentId);
  const sharedDir = path.join(ROOT, 'workspace', 'shared');

  fs.mkdirSync(privateDir, { recursive: true });
  fs.mkdirSync(sharedDir, { recursive: true });

  return {
    private: privateDir,
    shared: sharedDir,
    // agent 相对路径 → private 目录绝对路径
    resolve: (relPath) => path.join(privateDir, relPath),
    // agent 相对路径 → shared 目录绝对路径
    sharedResolve: (relPath) => path.join(sharedDir, relPath),
  };
}

/**
 * 列出所有工作区
 * @returns {string[]} agentId 列表
 */
export function list() {
  const workspaceDir = path.join(ROOT, 'workspace');
  if (!fs.existsSync(workspaceDir)) return [];
  return fs.readdirSync(workspaceDir).filter(f => 
    fs.statSync(path.join(workspaceDir, f)).isDirectory()
  );
}

/**
 * 获取工作区索引（agentId → 路径映射）
 * @param {string} dataDir - data 目录路径
 * @returns {Object} { agentId: { private, shared, createdAt } }
 */
export function getIndex(dataDir) {
  const indexFile = path.join(dataDir, 'workspace-index.json');
  if (!fs.existsSync(indexFile)) return {};
  return JSON.parse(fs.readFileSync(indexFile, 'utf8'));
}

/**
 * 保存工作区索引
 * @param {string} dataDir - data 目录路径
 * @param {Object} index - 索引对象
 */
export function saveIndex(dataDir, index) {
  const indexFile = path.join(dataDir, 'workspace-index.json');
  fs.writeFileSync(indexFile, JSON.stringify(index, null, 2), 'utf8');
}
