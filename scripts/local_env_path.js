/*
 * 脚本名称：本地 .env 路径解析
 * 描述：按优先级查找本地 .env 文件，供 local_env.js 与各独立本地工具共用。
 *       查找顺序：仓库根目录 .env -> dekt_gui_app/.env -> scripts/.env。
 *       若均不存在，默认返回仓库根目录 .env 路径（用于首次创建）。
 */
const fs = require('fs');
const path = require('path');

const CANDIDATE_ENV_PATHS = [
    path.join(__dirname, '..', '.env'),
    path.join(__dirname, '..', 'dekt_gui_app', '.env'),
    path.join(__dirname, '.env'),
];

function resolveEnvFile() {
    for (const candidate of CANDIDATE_ENV_PATHS) {
        if (fs.existsSync(candidate)) {
            return candidate;
        }
    }
    return CANDIDATE_ENV_PATHS[0];
}

module.exports = { resolveEnvFile };
