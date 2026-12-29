// Only run in CI against the packaged test build and a newly created, disposable profile.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { chromium } = require('playwright-core');

assert.equal(process.env.GITHUB_ACTIONS, 'true');
const exe = path.resolve(process.argv[2]);
assert.ok(exe.endsWith('/MusicFreeMigrationTest-linux-x64/MusicFree'));
const profile = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP, 'mf-ui-'));
const images = path.resolve('migration-ui');
fs.mkdirSync(images);
const dbName = path.join(profile, 'musicfree.db');
fs.writeFileSync(path.join(profile, 'config.json'), JSON.stringify({
    'normal.checkUpdate': false,
    'normal.language': 'zh-CN',
    'plugin.autoUpdatePlugin': false,
}));
const plugins = path.join(profile, 'musicfree-plugins');
fs.mkdirSync(plugins);
const source = {
    title: '岛上的灯塔', artist: '示例乐团', album: '夜航测试专辑', duration: 201,
    platform: '旧曲库', id: 'old-01',
};
const hit = { ...source, platform: '测试曲库', id: 'new-51', extraKey: 'fixture' };
fs.writeFileSync(path.join(plugins, 'fixture.js'), [
    'module.exports = { platform: "测试曲库", version: "1.0.0", supportedSearchType: ["music"],',
    'async search() { return {isEnd: true, data: [' + JSON.stringify(hit) + ']}; },',
    'async getMediaSource() { return null; } };',
].join('\n'));

function withDB(fn) {
    const db = new DatabaseSync(dbName);
    try {
        return fn(db);
    } finally {
        db.close();
    }
}
function saved() {
    return withDB(db => db.prepare(
        "SELECT r.*, m.raw FROM sheet_music_relation r JOIN music_items m ON r.platform=m.platform AND r.music_id=m.id WHERE r.sheet_id='favorite'",
    ).all());
}

async function session(check) {
    const file = path.join(profile, 'DevToolsActivePort');
    fs.rmSync(file, { force: true });
    const app = spawn(exe, [
        '--user-data-dir=' + profile, '--remote-debugging-port=0',
        '--remote-debugging-address=127.0.0.1', '--disable-gpu',
    ], { stdio: 'inherit' });
    const done = once(app, 'exit');
    let browser, page;
    try {
        for (let t = 0; t < 150 && !fs.existsSync(file) && app.exitCode == null; t++) {
            await delay(120);
        }
        assert.ok(fs.existsSync(file), 'Test app failed to start');
        const port = Number(fs.readFileSync(file, 'utf8').split('\n')[0]);
        browser = await chromium.connectOverCDP('http://127.0.0.1:' + port);
        for (let t = 0; t < 120 && !page; t++) {
            page = browser.contexts().flatMap(context => context.pages())
                .find(p => p.url().includes('main_window'));
            if (!page) await delay(150);
        }
        assert.ok(page, 'No main window');
        page.setDefaultTimeout(15000);
        const open = page.locator('.p-local-sheet button').filter({ hasText: /更换歌曲来源|Change song sources/ });
        await open.waitFor();
        await check(page, open);
    } catch (error) {
        if (page && !page.isClosed()) {
            await page.screenshot({ path: path.join(images, 'failure.png') }).catch(() => {});
            console.error((await page.locator('body').innerText()).slice(0, 800));
        }
        throw error;
    } finally {
        if (browser) await browser.close().catch(() => {});
        if (app.exitCode == null) app.kill('SIGTERM');
        await done;
    }
}

async function scenario() {
    // First boot creates the actual application schema.
    await session(async () => {});
    withDB(db => {
        db.prepare('INSERT INTO music_items(platform,id,title,artist,album,duration,raw) VALUES(?,?,?,?,?,?,?)')
            .run(source.platform, source.id, source.title, source.artist, source.album, source.duration, JSON.stringify(source));
        db.prepare('INSERT INTO sheet_music_relation(sheet_id,platform,music_id,sort_order,added_at) VALUES(?,?,?,?,?)')
            .run('favorite', source.platform, source.id, -7, 123456);
    });
    await session(async (page, open) => {
        const panel = page.locator('.source-migration');
        const close = page.locator('.modal__close');
        const submit = page.locator('.modal__footer button').last();
        const choose = panel.locator('.source-migration__choice').filter({ hasText: '测试曲库' });
        async function inspect(name) {
            await delay(350);
            const bounds = await close.boundingBox();
            assert.ok(bounds && bounds.width && bounds.y >= 0, 'Visible close button');
            const state = await panel.evaluate(el => ({
                text: getComputedStyle(el).color,
                background: getComputedStyle(el.closest('.modal')).backgroundColor,
                overflow: el.scrollWidth - el.clientWidth,
            }));
            assert.ok(state.overflow <= 2, JSON.stringify(state));
            assert.notEqual(state.text, state.background);
            await page.screenshot({ path: path.join(images, name + '.png') });
            return state;
        }
        await open.click();
        await choose.click();
        const dark = await inspect('01-default');
        await close.click();
        await panel.waitFor({ state: 'detached' });
        await open.click();
        await choose.click();
        const light = await page.addStyleTag({ path: 'res/builtin-themes/light/index.css' });
        const day = await inspect('02-light');
        assert.notEqual(day.text, dark.text);
        await submit.click();
        await panel.locator('.source-migration__card').first().waitFor();
        await page.locator('.modal__footer button').filter({ hasText: /核对变更（1）|Review changes \(1\)/ }).waitFor();
        await inspect('03-review');
        await page.keyboard.press('Escape');
        await panel.waitFor({ state: 'detached' });
        assert.equal(saved()[0].platform, source.platform);
        await light.evaluate(el => el.remove());
        await open.click();
        await choose.click();
        await page.addStyleTag({ path: 'res/builtin-themes/pure-black/index.css' });
        await submit.click();
        await page.locator('.modal__footer button').filter({ hasText: /核对变更（1）|Review changes \(1\)/ }).click();
        await inspect('04-black-confirm');
        await page.addStyleTag({ content: ':root { --color-text-primary: rgb(248, 237, 214); --color-bg-modal: rgb(34, 32, 48); }' });
        const custom = await inspect('05-custom');
        assert.equal(custom.text, 'rgb(248, 237, 214)');
        assert.equal(custom.background, 'rgb(34, 32, 48)');
        await submit.click();
        await panel.waitFor({ state: 'detached' });
    });
    await session(async () => {
        const items = saved();
        assert.equal(items.length, 1);
        const [row] = items;
        assert.equal(row.platform, hit.platform);
        assert.equal(row.music_id, hit.id);
        assert.equal(row.sort_order, -7);
        assert.equal(row.added_at, 123456);
        assert.equal(JSON.parse(row.raw).extraKey, 'fixture');
        console.log('Verified selection, cancellation, color tokens, save and relaunch.');
    });
}
scenario().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
