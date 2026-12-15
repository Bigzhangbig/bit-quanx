/*
 * 脚本名称：本地调试-社会实践视频自动刷时长
 * 描述：自动完成 xsshsj.bit.edu.cn 社会实践平台的视频观看任务。
 *       通过 JSESSIONID Cookie 鉴权，轮询上报每个视频的累计观看时长，
 *       直到达到该视频要求的最小时长（duration 字段）。
 *
 * 用法：
 *   1) Gist 的 bit_cookies.json 中包含 social_jsessionid 字段，
 *      脚本启动前会自动调用 local_sync_gist.js 拉取最新值。
 *   2) 运行：
 *        node scripts/local_social_video.js
 *
 * 可选参数：
 *   --video-id <id>   只刷指定视频 ID（可多次传入）
 *   --interval <ms>   自定义上报间隔毫秒数（默认 5000）
 */
const path = require('path');
const Env = require('./local_env');
const { spawnSync } = require('child_process');

// ---------- 命令行参数解析 ----------
const args = process.argv.slice(2);
const targetIds = [];
let intervalMs = 5000;
for (let i = 0; i < args.length; i++) {
    if (args[i] === '--video-id' && args[i + 1]) {
        targetIds.push(Number(args[++i]));
    } else if (args[i] === '--interval' && args[i + 1]) {
        intervalMs = Number(args[++i]);
    }
}

// ---------- 先同步 Gist（拉取最新 JSESSIONID） ----------
try {
    const syncPath = path.join(__dirname, 'local_sync_gist.js');
    spawnSync(process.execPath, [syncPath], { stdio: 'inherit' });
} catch (e) {
    console.log('[LocalSync] 同步 Gist 失败（忽略继续）:', e.message || e);
}

// 同步后重新加载 Env，拿到最新数据
const $ = new Env('SocialVideo');

// ---------- 鉴权 Cookie ----------
const JSESSIONID = $.getdata('social_jsessionid');
if (!JSESSIONID) {
    console.error('[Error] 未配置 social_jsessionid');
    console.error('  请在 Gist 的 bit_cookies.json 中添加 "social_jsessionid" 字段，');
    console.error(`  或直接写入本地 .env（${require('./local_env_path').resolveEnvFile()}）：social_jsessionid=你的值`);
    process.exit(1);
}

const BASE = 'https://xsshsj.bit.edu.cn';
const COMMON_HEADERS = {
    'Cookie': `JSESSIONID=${JSESSIONID}`,
    'Accept': '*/*',
    'Accept-Language': 'zh-CN,zh;q=0.9',
    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
    'Referer': `${BASE}/`,
};

// ---------- 工具函数（Promise 化） ----------
function httpGet(url) {
    return new Promise((resolve, reject) => {
        $.get({ url, headers: COMMON_HEADERS }, (err, resp, body) => {
            if (err) return reject(err);
            try {
                resolve(JSON.parse(body));
            } catch (e) {
                reject(new Error(`JSON parse failed: ${body.slice(0, 200)}`));
            }
        });
    });
}

function httpPost(url, body) {
    return new Promise((resolve, reject) => {
        $.post(
            {
                url,
                headers: { ...COMMON_HEADERS, 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            },
            (err, resp, data) => {
                if (err) return reject(err);
                try {
                    resolve(JSON.parse(data));
                } catch (e) {
                    reject(new Error(`JSON parse failed: ${data.slice(0, 200)}`));
                }
            }
        );
    });
}

function sleep(ms) {
    return new Promise(r => setTimeout(r, ms));
}

// ---------- 主逻辑 ----------
async function getVideoList() {
    const res = await httpGet(`${BASE}/social/publish/mobile/video/getVideoList`);
    if (res.code !== 0) {
        throw new Error(`getVideoList 失败: ${JSON.stringify(res)}`);
    }
    return res.data;
}

async function saveGkjl(videoId, duration) {
    const res = await httpPost(`${BASE}/social/publish/mobile/video/saveGkjl`, { videoId, duration });
    if (res.code !== 0) {
        throw new Error(`saveGkjl 失败 (videoId=${videoId}): ${JSON.stringify(res)}`);
    }
    return res;
}

async function watchVideo(video, intervalSec) {
    const { id, videoTitle, duration: minDuration, videoDuration } = video;
    const totalSec = Math.ceil(videoDuration);   // 视频实际时长（秒）
    const targetSec = totalSec;                  // 需要刷完整视频时长

    console.log(`\n▶ 开始刷视频 [${id}] "${videoTitle}"`);
    console.log(`  视频完整时长: ${totalSec}s | 最低要求时长: ${minDuration}s`);

    let elapsed = 0;
    let round = 0;
    while (elapsed < targetSec) {
        round++;
        elapsed = Math.min(elapsed + intervalSec, targetSec);
        // 加上随机抖动（0~0.5s），模拟真实播放
        const jitter = Math.random() * 0.5;
        const reportedDuration = Number((elapsed + jitter).toFixed(6));

        try {
            await saveGkjl(id, reportedDuration);
            const pct = Math.min(100, ((elapsed / targetSec) * 100).toFixed(1));
            console.log(`  [轮次${round}] 上报 duration=${reportedDuration.toFixed(2)}s  进度 ${pct}%`);
        } catch (e) {
            console.error(`  [轮次${round}] 上报失败:`, e.message);
        }

        if (elapsed < targetSec) {
            await sleep(intervalSec * 1000);
        }
    }

    console.log(`✔ 视频 [${id}] 完成，累计上报 ${elapsed.toFixed(2)}s\n`);
}

async function main() {
    console.log('=== 社会实践视频自动刷时长 ===');
    console.log(`上报间隔: ${intervalMs}ms`);

    let videos;
    try {
        videos = await getVideoList();
    } catch (e) {
        console.error('[Error] 获取视频列表失败:', e.message);
        console.error('  请检查 social_jsessionid 是否有效（Session 可能已过期）');
        process.exit(1);
    }

    console.log(`获取到 ${videos.length} 个视频`);

    // 统计已观看/未观看（wcstatus: 1=已观看, 2=未观看）
    const watched = videos.filter(v => v.wcstatus === 1);
    const unwatched = videos.filter(v => v.wcstatus === 2);
    console.log(`已观看: ${watched.length} 个 | 未观看: ${unwatched.length} 个`);

    // 过滤指定 ID
    if (targetIds.length > 0) {
        videos = videos.filter(v => targetIds.includes(v.id));
        console.log(`过滤后: ${videos.length} 个视频 (IDs: ${targetIds.join(',')})`);
    } else {
        // 默认跳过已观看视频
        videos = unwatched;
    }

    if (videos.length === 0) {
        console.log('[Done] 无需处理的视频');
        return;
    }

    const intervalSec = intervalMs / 1000;

    // 逐个视频依次完成
    for (const video of videos) {
        if (video.wcstatus === 1 && targetIds.length === 0) {
            console.log(`\n⏭ 跳过已观看视频 [${video.id}] "${video.videoTitle}" (wcstatus=1)`);
            continue;
        }
        await watchVideo(video, intervalSec);
        // 视频之间随机等待 2~5 秒，模拟人工切换
        const gap = 2000 + Math.random() * 3000;
        console.log(`  等待 ${(gap / 1000).toFixed(1)}s 后继续下一个视频...`);
        await sleep(gap);
    }

    console.log('\n=== 全部视频已完成 ===');
}

main().catch(e => {
    console.error('[Fatal]', e);
    process.exit(1);
});
