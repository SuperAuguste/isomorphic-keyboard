import express from "express";
import { toBuffer as toOscBuffer } from "osc-min";
import dgram from "dgram";
import { ServerSentEventGenerator } from "@starfederation/datastar-sdk/node";
import { evaluateSource, Interval, str } from "sonic-weave";
import ejs from "ejs";

const trueMod = (n: number, d: number) => ((n % d) + d) % d;

class Degree {
    label: string
    ratio: number

    constructor(label: string, ratio: number) {
        this.label = label;
        this.ratio = ratio;
    }
}

class Tuning {
    rootFrequency: number
    degrees: Degree[]
    equave: number

    constructor(rootFrequency: number, degrees: Degree[]) {
        this.rootFrequency = rootFrequency;
        this.degrees = degrees;
        this.equave = degrees[degrees.length - 1].ratio;
    }

    static parseFromSonicWeave(source: string): Tuning {
        const visitor = evaluateSource(source);
        const scale = visitor.mutables.get('$') as Interval[];
        const context = visitor.rootContext;

        return new Tuning(
            context?.unisonFrequency?.toHertz() ?? 440.0,
            scale.map(_ => (new Degree(_.label || _.toString(), _.value.valueOf()))),
        );
    }
}

class MidiKey {
    label: string
    equave: number
    frequency: number

    constructor (label: string, equave: number, frequency: number) {
        this.label = label;
        this.equave = equave;
        this.frequency = frequency;
    }
};


class MidiKeys {
    /** Always of length 128. */
    keys: MidiKey[]

    constructor (tuning: Tuning, midiRoot: number = 60) {
        this.keys = new Array(128);
        for (let midiKeyIndex = 0; midiKeyIndex < 128; midiKeyIndex++) {
            const absoluteDegree = midiKeyIndex - midiRoot;

            const degreeIndex = trueMod(absoluteDegree, tuning.degrees.length);
            const degree = tuning.degrees[degreeIndex];

            const equave = Math.floor(absoluteDegree / tuning.degrees.length);
            const frequency = tuning.rootFrequency * degree.ratio * (tuning.equave ** equave);

            this.keys[midiKeyIndex] = new MidiKey(degree.label, equave, frequency);
        }
    }
}

class Layout {
    midiKeyIndexes: (number | null)[][]

    // TODO(Auguste December 22, 2026): Use my brain and figure out the math here, probably some lattice stuff?
    constructor (
        /** aka "up and to the left edosteps" when `oddRowOffset - evenRowOffset = nextColumnOffset` */
        evenRowOffset: number,
        /** aka "up and to the right edosteps" when `oddRowOffset - evenRowOffset = nextColumnOffset` */
        oddRowOffset: number,
        /** aka "to the right edosteps" */
        nextColumnOffset: number,
        center: number = 60,
        rows: number = 30,
        columns: number = 30,
    ) {
        this.midiKeyIndexes = new Array(rows);
        
        let rowOffset = Math.ceil(
            center
            - columns * nextColumnOffset / 2
            - (rows / 2) * (evenRowOffset + oddRowOffset) / 2
        );
        for (let rowIndex = rows - 1; rowIndex >= 0; rowIndex--) {
            let offset = rowOffset;
            
            const row = new Array(columns);
            for (let columnIndex = 0; columnIndex < columns; columnIndex++) {
                row[columnIndex] = offset >= 0 && offset <= 127 ? offset : null;
                offset += nextColumnOffset;
            }
            this.midiKeyIndexes[rowIndex] = row;

            rowOffset += rowIndex % 2 === 0 ? oddRowOffset : evenRowOffset;
        }
    }
}

// const tuning = Tuning.parseFromSonicWeave("tet(31)");
// const midiKeys = new MidiKeys(tuning);
// const layout = new Layout(13, 18, 5);

// const tuning = Tuning.parseFromSonicWeave("tet(12)");
// const midiKeys = new MidiKeys(tuning);
// const layout = new Layout(5, 7, 2);

// const tuning = Tuning.parseFromSonicWeave("tet(5)");
// const midiKeys = new MidiKeys(tuning);
// const layout = new Layout(2, 3, 1);

const tuning = Tuning.parseFromSonicWeave("tet(7)");
const midiKeys = new MidiKeys(tuning);
const layout = new Layout(2, 5, 3);

// const tuning = Tuning.parseFromSonicWeave("tet(9)");
// const midiKeys = new MidiKeys(tuning);
// const layout = new Layout(4, 5, 1);

// const tuning = Tuning.parseFromSonicWeave(`
//     2\\11
//     4\\11
//     5\\11
//     7\\11
//     9\\11
//     11\\11
// `);
// const midiKeys = new MidiKeys(tuning);
// const layout = new Layout(3, 3, 1);

class Buffers {
    bufferIndex: number = 0
    bufferIndexMap: Map<number, number> = new Map()
    frequencies: [number, number, number, number] = [0, 0, 0, 0]
    gates: [boolean, boolean, boolean, boolean] = [false, false, false, false]

    noteOn(midiKeys: MidiKeys, midiKeyIndex: number): boolean {
        for (let i = 0; i < 4; i++) {
            if (!this.gates[this.bufferIndex]) break;
            this.bufferIndex = (this.bufferIndex + 1) % 4;
        }

        if (this.gates[this.bufferIndex]) return false;

        this.bufferIndexMap.set(midiKeyIndex, this.bufferIndex);
        this.gates[this.bufferIndex] = true;
        this.frequencies[this.bufferIndex] = midiKeys.keys[midiKeyIndex].frequency;
        this.bufferIndex = (this.bufferIndex + 1) % 4;

        return true;
    }

    noteOff(midiKeyIndex: number) {
        const bufferIndex = this.bufferIndexMap.get(midiKeyIndex);
        if (bufferIndex === undefined) throw new Error("Invalid noteOff");

        this.bufferIndexMap.delete(midiKeyIndex);
        if (!this.gates[bufferIndex]) throw new Error("Invalid noteOff");
        this.gates[bufferIndex] = false;
    }

    toOscBuffer(timetag: Date) {
        return toOscBuffer({
            timetag,
            elements: [
                {
                    address: "/synth/frequencies",
                    args: this.frequencies.map(frequency => ({type: "float", value: frequencyToVOct(frequency)})),
                },
                {
                    address: "/synth/gates",
                    args: this.gates.map(gate => ({type: "float", value: (gate ? 1 : 0) * 10})),
                }
            ]
        })
    }
}

class Client {
    stream: ServerSentEventGenerator
    localMidiKeyIndexes: Set<number>

    constructor (stream: ServerSentEventGenerator) {
        this.stream = stream;
        this.localMidiKeyIndexes = new Set()
    }

    sync(activeMidiKeyIndexesArray: number[]) {
        this.stream.patchSignals(JSON.stringify({activeMidiKeyIndexesArray}));
    }
}

let buffers = new Buffers();
let clients = new Map<string, Client>();
let activeMidiKeyIndexes = new Set<number>();
let activeMidiKeyIndexesArray = new Array(128).fill(false);

const app = express();
app.get("/", async (req, res) => res.send(await ejs.renderFile("index.ejs", {layout, midiKeys})));
app.post("/cqrs", async (req, res) => {    
    const reader = await ServerSentEventGenerator.readSignals(req);    
    if (!reader.success) return;
    
    const clientId = reader.signals.clientId;
    if (typeof clientId !== "string") return;

    res.on("close", async () => {
        clients.get(clientId)?.stream.close();
        clients.delete(clientId);
        await updateActiveMidiKeyIndexes();
    });

    ServerSentEventGenerator.stream(req, res, (stream) => {
        const client = new Client(stream);
        clients.set(clientId, client);
        client.sync(activeMidiKeyIndexesArray);
    }, {keepalive: true});
});

app.post("/sync-keys", async (req, res) => {
    const reader = await ServerSentEventGenerator.readSignals(req);
    if (!reader.success) return;

    const clientId = reader.signals.clientId;
    if (typeof clientId !== "string") return;

    const client = clients.get(clientId);
    if (!client) return;

    const pointersToMidiKeyIndex = reader.signals.pointersToMidiKeyIndex ?? {};
    if (typeof pointersToMidiKeyIndex !== "object") return;

    try {
        const keys = Object.values(pointersToMidiKeyIndex).slice(0, 16).map(_ => parseInt(_ as any));
        if (!keys.every(_ => _ >= 0 && _ <= 127)) throw new Error();
        client.localMidiKeyIndexes = new Set(keys);
    } catch {
        return;
    }

    await updateActiveMidiKeyIndexes();

    res.status(204).end();
});

app.listen(80, "0.0.0.0");

const socket = dgram.createSocket("udp4");

function frequencyToVOct(frequency: number): number {
    // V/Oct is a relative encoding but we just assume middle C is the root which is typically right.
    const middleC = 261.626;
    return Math.log2(frequency / middleC);
}

async function updateActiveMidiKeyIndexes() {
    const oldActiveMidiKeyIndexes = new Set(activeMidiKeyIndexes);

    if (clients.size === 0) {
        activeMidiKeyIndexes = new Set();
    } else {
        activeMidiKeyIndexes = new Set();
        for (const client of clients.values()) {
            activeMidiKeyIndexes = activeMidiKeyIndexes.union(client.localMidiKeyIndexes);
        }
    }

    const newlyOnMidiKeyIndexes = activeMidiKeyIndexes.difference(oldActiveMidiKeyIndexes);
    const newlyOffMidiKeyIndexes = oldActiveMidiKeyIndexes.difference(activeMidiKeyIndexes);

    for (const midiKeyIndex of newlyOffMidiKeyIndexes) {
        buffers.noteOff(midiKeyIndex);
    }

    for (const midiKeyIndex of newlyOnMidiKeyIndexes) {
        if (!buffers.noteOn(midiKeys, midiKeyIndex)) {
            activeMidiKeyIndexes.delete(midiKeyIndex);
        }
    }

    activeMidiKeyIndexesArray = new Array(128).fill(false);
    for (const midiKeyIndex of activeMidiKeyIndexes)  {
        activeMidiKeyIndexesArray[midiKeyIndex] = true;
    }

    for (const client of clients.values()) client.sync(activeMidiKeyIndexesArray);
    await sync(buffers);
}

function sync(buffers: Buffers): Promise<void> {
    return new Promise(resolve => {
        socket.send(buffers.toOscBuffer(new Date()), 7001, "127.0.0.1", err => {
            if (err) console.error(err);
            resolve();
        });
    });
}

await sync(buffers);
