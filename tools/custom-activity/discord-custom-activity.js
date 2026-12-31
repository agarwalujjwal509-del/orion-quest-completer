/**
 * Discord Custom Game Activity & Rich Presence (Zero Dependencies)
 * Owner & Developer: narutoog
 * Run with: node discord-custom-activity.js
 */

const net = require('net');
const crypto = require('crypto');

/* ── CONFIGURATION (Edit as you like!) ────────────────────────────── */
const CONFIG = {
    // 1. Get an Application ID from https://discord.com/developers/applications
    // The Application Name you give it on the portal becomes your "Playing <Game Name>" title!
    // (A default test ID is provided, but creating your own lets you name your game anything!)
    APPLICATION_ID: '383226320970055681', 

    // Text shown on your profile
    DETAILS: 'Chapter 5: Final Encounter',       // Line 1 under game name
    STATE: 'Party: 3/4 | Hard Mode',             // Line 2 under game name

    // Logo / Image settings
    // You can upload an image under "Rich Presence -> Art Assets" in the Developer Portal,
    // OR paste any direct https:// image URL!
    LARGE_IMAGE: 'https://cdn.discordapp.com/embed/avatars/0.png', // Main Logo
    LARGE_TEXT: 'Main Game Logo',                                  // Hover tooltip
    SMALL_IMAGE: 'https://cdn.discordapp.com/embed/avatars/1.png', // Small icon at bottom-right
    SMALL_TEXT: 'Level 100',                                       // Hover tooltip

    // Elapsed time (shows "00:15 elapsed")
    SHOW_ELAPSED_TIME: true,

    // Buttons (shown to people viewing your profile - up to 2 buttons)
    BUTTONS: [
        { label: 'Website / Guide', url: 'https://discord.com' },
        { label: 'Join Community', url: 'https://discord.gg' }
    ]
};

/* ── DISCORD IPC ENGINE (Do not edit below unless experienced) ─────── */

function encodePacket(op, data) {
    const payload = Buffer.from(JSON.stringify(data));
    const header = Buffer.alloc(8);
    header.writeInt32LE(op, 0);
    header.writeInt32LE(payload.length, 4);
    return Buffer.concat([header, payload]);
}

function findDiscordPipe() {
    return new Promise((resolve, reject) => {
        let tried = 0;
        const total = 10;
        for (let i = 0; i < total; i++) {
            const pipePath = `\\\\.\\pipe\\discord-ipc-${i}`;
            const s = net.createConnection(pipePath);
            s.once('connect', () => {
                s.removeAllListeners();
                resolve(s);
            });
            s.once('error', () => {
                tried++;
                if (tried === total) {
                    reject(new Error('Discord is not running! Please start the Discord Desktop app first.'));
                }
            });
        }
    });
}

async function start() {
    console.log('\n======================================================');
    console.log('   Discord Custom Game Activity & Rich Presence');
    console.log('======================================================\n');
    console.log('[*] Connecting to Discord...');

    let socket;
    try {
        socket = await findDiscordPipe();
        console.log('[+] Connected to Discord Desktop!');
    } catch (err) {
        console.error('[-] Connection failed:', err.message);
        process.exit(1);
    }

    // Handshake
    socket.write(encodePacket(0, {
        v: 1,
        client_id: CONFIG.APPLICATION_ID
    }));

    socket.on('data', (data) => {
        try {
            const op = data.readInt32LE(0);
            const len = data.readInt32LE(4);
            const payload = JSON.parse(data.slice(8, 8 + len).toString());

            if (payload.cmd === 'DISPATCH' && payload.evt === 'READY') {
                console.log(`[+] Logged in as: ${payload.data.user.username}#${payload.data.user.discriminator || '0'}`);
                
                const activity = {
                    details: CONFIG.DETAILS || undefined,
                    state: CONFIG.STATE || undefined,
                    timestamps: CONFIG.SHOW_ELAPSED_TIME ? { start: Math.floor(Date.now() / 1000) } : undefined,
                    assets: {
                        large_image: CONFIG.LARGE_IMAGE || undefined,
                        large_text: CONFIG.LARGE_TEXT || undefined,
                        small_image: CONFIG.SMALL_IMAGE || undefined,
                        small_text: CONFIG.SMALL_TEXT || undefined
                    },
                    buttons: CONFIG.BUTTONS && CONFIG.BUTTONS.length > 0 ? CONFIG.BUTTONS : undefined
                };

                const packet = encodePacket(1, {
                    cmd: 'SET_ACTIVITY',
                    args: {
                        pid: process.pid,
                        activity: activity
                    },
                    nonce: crypto.randomUUID()
                });

                socket.write(packet);
                console.log('\n[✔] Custom Game Activity is now LIVE on your Discord profile!');
                console.log('------------------------------------------------------');
                console.log(`- Details: ${CONFIG.DETAILS}`);
                console.log(`- State:   ${CONFIG.STATE}`);
                console.log(`- Logo:    ${CONFIG.LARGE_IMAGE}`);
                console.log('------------------------------------------------------');
                console.log('[!] Keep this window open to maintain your activity.');
                console.log('[!] Press Ctrl + C to stop and clear your status.\n');
            }
        } catch (e) {
            // Ignore parse chunks
        }
    });

    socket.on('close', () => {
        console.log('[-] Discord closed the connection.');
        process.exit(0);
    });

    socket.on('error', (err) => {
        console.error('[-] Socket error:', err.message);
    });

    // Graceful cleanup on Ctrl + C
    const cleanup = () => {
        console.log('\n[*] Clearing activity and exiting...');
        try {
            socket.write(encodePacket(1, {
                cmd: 'SET_ACTIVITY',
                args: { pid: process.pid, activity: null },
                nonce: crypto.randomUUID()
            }));
            setTimeout(() => {
                socket.end();
                process.exit(0);
            }, 300);
        } catch (_) {
            process.exit(0);
        }
    };

    process.on('SIGINT', cleanup);
    process.on('SIGTERM', cleanup);
}

start();
