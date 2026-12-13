import express from "express";
import { toBuffer as toOscBuffer } from "osc-min";
import dgram from "dgram";
import { ServerSentEventGenerator } from "@starfederation/datastar-sdk/node";

let cqrses = new Set<ServerSentEventGenerator>();
let edosteps: Record<string, number | ""> = {};

let bufferIndex = 0;
const voiceCount = 4;
let frequencies = new Array(voiceCount).fill(0);
let gates = new Array(voiceCount).fill(0);

const app = express();
app.get("/", (req, res) => res.sendFile("index.html", {root: import.meta.dirname}));
app.get("/cqrs", async (req, res) => {
    const reader = await ServerSentEventGenerator.readSignals(req);
    if (!reader.success) return;

    ServerSentEventGenerator.stream(req, res, (stream) => {
        cqrses.add(stream);
        req.on("close", () => cqrses.delete(stream));

        stream.patchSignals(JSON.stringify(edosteps));
    }, {keepalive: true});
});

app.get("/note-on/:edostep", async (req, res) => {
    let edostep;
    try {
        edostep = parseInt(req.params.edostep);
    } catch {
        res.status(400).end();
        return;
    }

    console.log('try', req.params.edostep);

    if (typeof edosteps[`edostep${edostep}`] !== "number") {
        for (let i = 0; i < voiceCount; i++) {
            if (gates[bufferIndex] === 0) break;
            bufferIndex = (bufferIndex + 1) % voiceCount;
        }

        if (gates[bufferIndex] === 0) {
            gates[bufferIndex] = 1;
            frequencies[bufferIndex] = 440 * 2 ** (edostep / 12);
            edosteps[`edostep${edostep}`] = bufferIndex;
            bufferIndex = (bufferIndex + 1) % voiceCount;
        }
    } else {
        console.log(123);
    }

    for (const stream of cqrses) {
        stream.patchSignals(JSON.stringify(edosteps));
    }
    await sync();

    res.status(204).end();
});

app.get("/note-off/:edostep", async (req, res) => {
    let edostep;
    try {
        edostep = parseInt(req.params.edostep);
    } catch {
        res.status(400).end();
        return;
    }

    const oldBufferIndex = edosteps[`edostep${edostep}`];
    if (typeof oldBufferIndex === "number") {
        gates[oldBufferIndex] = 0;
        edosteps[`edostep${edostep}`] = "";
    }

    for (const stream of cqrses) {
        stream.patchSignals(JSON.stringify(edosteps));
    }
    await sync();

    res.status(204).end();
});

app.listen(80, "0.0.0.0");

const socket = dgram.createSocket("udp4");

function frequencyToVOct(frequency: number): number {
    // V/Oct is a relative encoding but we just assume middle C is the root which is typically right.
    const middleC = 261.626;
    return Math.log2(frequency / middleC);
}

function sync(): Promise<void> {
    return new Promise(resolve => {
        const b = toOscBuffer({
            timetag: new Date(),
            elements: [
                {
                    address: "/synth/frequencies",
                    args: frequencies.map(frequency => ({type: "float", value: frequencyToVOct(frequency)})),
                },
                {
                    address: "/synth/gates",
                    args: gates.map(gate => ({type: "float", value: gate*10})),
                }
            ]
        });

        console.log(new TextDecoder().decode(b));

        socket.send(b, 7001, "127.0.0.1", err => {
            if (err) console.error(err);
            resolve();
        });
    });
}

await sync();
