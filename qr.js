// Kompakt, 100% offline ISO/IEC 18004 QR-kodgenerator (Version 1-6, ECC M, Byte-läge)
(function (global) {
    const VERSIONS_M = [
        null,
        { size: 21, align: [],        blocks: 1, dataPerBlock: 16, ecPerBlock: 10 }, // V1: max 14 bytes
        { size: 25, align: [6, 18],   blocks: 1, dataPerBlock: 28, ecPerBlock: 16 }, // V2: max 26 bytes
        { size: 29, align: [6, 22],   blocks: 1, dataPerBlock: 44, ecPerBlock: 26 }, // V3: max 42 bytes
        { size: 33, align: [6, 26],   blocks: 2, dataPerBlock: 32, ecPerBlock: 18 }, // V4: max 62 bytes
        { size: 37, align: [6, 30],   blocks: 2, dataPerBlock: 43, ecPerBlock: 24 }, // V5: max 84 bytes
        { size: 41, align: [6, 34],   blocks: 4, dataPerBlock: 27, ecPerBlock: 16 }  // V6: max 106 bytes
    ];

    // GF(256) tabeller (primitivt polynom 0x11D)
    const GF_EXP = new Uint8Array(512);
    const GF_LOG = new Uint8Array(256);
    (function initGF() {
        let x = 1;
        for (let i = 0; i < 255; i++) {
            GF_EXP[i] = x;
            GF_LOG[x] = i;
            x <<= 1;
            if (x & 0x100) x ^= 0x11D;
        }
        for (let i = 255; i < 512; i++) {
            GF_EXP[i] = GF_EXP[i - 255];
        }
    })();

    function gfMul(a, b) {
        if (a === 0 || b === 0) return 0;
        return GF_EXP[GF_LOG[a] + GF_LOG[b]];
    }

    function rsGeneratorPoly(degree) {
        let poly = [1];
        for (let i = 0; i < degree; i++) {
            const next = new Array(poly.length + 1).fill(0);
            const factor = GF_EXP[i];
            for (let j = 0; j < poly.length; j++) {
                next[j] ^= poly[j];
                next[j + 1] ^= gfMul(poly[j], factor);
            }
            poly = next;
        }
        return poly;
    }

    function rsEncode(data, ecCount) {
        const gen = rsGeneratorPoly(ecCount);
        const rem = new Uint8Array(ecCount);
        for (let i = 0; i < data.length; i++) {
            const factor = data[i] ^ rem[0];
            rem.copyWithin(0, 1);
            rem[ecCount - 1] = 0;
            if (factor !== 0) {
                for (let j = 0; j < ecCount; j++) {
                    rem[j] ^= gfMul(gen[j + 1], factor);
                }
            }
        }
        return rem;
    }

    function formatInfoBits(maskPattern) {
        // ECC Level M = 00
        const data = maskPattern & 0x7;
        let rem = data << 10;
        for (let i = 4; i >= 0; i--) {
            if (rem & (1 << (i + 10))) {
                rem ^= 0x537 << i;
            }
        }
        return ((data << 10) | rem) ^ 0x5412;
    }

    function encodeBytesToCodewords(bytes, spec) {
        const totalDataBytes = spec.blocks * spec.dataPerBlock;
        const bits = [];
        const pushBits = (val, len) => {
            for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
        };

        // Byte-läge (0100) + längd (8 bitar för version 1-9)
        pushBits(0b0100, 4);
        pushBits(bytes.length, 8);
        for (let i = 0; i < bytes.length; i++) pushBits(bytes[i], 8);

        // Terminator (upp till 4 nollor)
        const maxBits = totalDataBytes * 8;
        const termLen = Math.min(4, maxBits - bits.length);
        pushBits(0, termLen);

        // Fyll ut till jämn byte
        while (bits.length % 8 !== 0) bits.push(0);

        const dataCodewords = new Uint8Array(totalDataBytes);
        let idx = 0;
        for (let i = 0; i < bits.length; i += 8) {
            let b = 0;
            for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
            dataCodewords[idx++] = b;
        }

        // Pad-bytes (0xEC, 0x11)
        const padBytes = [0xEC, 0x11];
        let padIdx = 0;
        while (idx < totalDataBytes) {
            dataCodewords[idx++] = padBytes[padIdx];
            padIdx ^= 1;
        }

        // Dela i block och beräkna Reed-Solomon ECC
        const dataBlocks = [];
        const ecBlocks = [];
        for (let b = 0; b < spec.blocks; b++) {
            const slice = dataCodewords.subarray(b * spec.dataPerBlock, (b + 1) * spec.dataPerBlock);
            dataBlocks.push(slice);
            ecBlocks.push(rsEncode(slice, spec.ecPerBlock));
        }

        // Interleava data och sedan ECC
        const result = [];
        for (let i = 0; i < spec.dataPerBlock; i++) {
            for (let b = 0; b < spec.blocks; b++) result.push(dataBlocks[b][i]);
        }
        for (let i = 0; i < spec.ecPerBlock; i++) {
            for (let b = 0; b < spec.blocks; b++) result.push(ecBlocks[b][i]);
        }
        return result;
    }

    function buildBaseMatrix(spec) {
        const size = spec.size;
        const modules = Array.from({ length: size }, () => new Uint8Array(size));
        const isFunc = Array.from({ length: size }, () => new Uint8Array(size));

        const setFunc = (r, c, dark) => {
            if (r < 0 || r >= size || c < 0 || c >= size) return;
            modules[r][c] = dark ? 1 : 0;
            isFunc[r][c] = 1;
        };

        // Finder patterns + separator
        const drawFinder = (top, left) => {
            for (let dr = -1; dr <= 7; dr++) {
                for (let dc = -1; dc <= 7; dc++) {
                    const r = top + dr;
                    const c = left + dc;
                    if (r < 0 || r >= size || c < 0 || c >= size) continue;
                    const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
                    const onBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
                    const inCenter = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
                    setFunc(r, c, inOuter && (onBorder || inCenter));
                }
            }
        };
        drawFinder(0, 0);
        drawFinder(0, size - 7);
        drawFinder(size - 7, 0);

        // Timing patterns
        for (let i = 8; i < size - 8; i++) {
            setFunc(6, i, i % 2 === 0);
            setFunc(i, 6, i % 2 === 0);
        }

        // Alignment patterns
        for (const r of spec.align) {
            for (const c of spec.align) {
                if (isFunc[r][c]) continue;
                for (let dr = -2; dr <= 2; dr++) {
                    for (let dc = -2; dc <= 2; dc++) {
                        const dist = Math.max(Math.abs(dr), Math.abs(dc));
                        setFunc(r + dr, c + dc, dist !== 1);
                    }
                }
            }
        }

        // Reservera format-info & dark module
        for (let i = 0; i <= 8; i++) {
            if (i !== 6) {
                setFunc(8, i, false);
                setFunc(i, 8, false);
            }
        }
        for (let i = size - 8; i < size; i++) {
            setFunc(8, i, false);
            setFunc(i, 8, false);
        }
        setFunc(size - 8, 8, true); // Dark module

        return { modules, isFunc };
    }

    function placeFormatBits(modules, size, maskPattern) {
        const fmt = formatInfoBits(maskPattern);
        const bit = (i) => (fmt >>> i) & 1;

        const copy1 = [
            [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
            [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]
        ];
        for (let i = 0; i < 15; i++) {
            const [r, c] = copy1[i];
            modules[r][c] = bit(14 - i);
        }

        for (let i = 0; i < 7; i++) {
            modules[size - 1 - i][8] = bit(14 - i);
        }
        for (let i = 0; i < 8; i++) {
            modules[8][size - 8 + i] = bit(7 - i);
        }
        modules[size - 8][8] = 1;
    }

    function maskCondition(mask, r, c) {
        switch (mask) {
            case 0: return (r + c) % 2 === 0;
            case 1: return r % 2 === 0;
            case 2: return c % 3 === 0;
            case 3: return (r + c) % 3 === 0;
            case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
            case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
            case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
            case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
            default: return false;
        }
    }

    function placeDataAndMask(base, codewords, maskPattern) {
        const size = base.modules.length;
        const modules = base.modules.map(row => new Uint8Array(row));
        const isFunc = base.isFunc;

        let bitIdx = 0;
        const totalBits = codewords.length * 8;
        let upward = true;

        for (let rightCol = size - 1; rightCol >= 1; rightCol -= 2) {
            if (rightCol === 6) rightCol--;
            for (let step = 0; step < size; step++) {
                const r = upward ? size - 1 - step : step;
                for (let dc = 0; dc < 2; dc++) {
                    const c = rightCol - dc;
                    if (isFunc[r][c]) continue;
                    let dark = false;
                    if (bitIdx < totalBits) {
                        const cw = codewords[bitIdx >>> 3];
                        dark = Boolean((cw >>> (7 - (bitIdx & 7))) & 1);
                        bitIdx++;
                    }
                    if (maskCondition(maskPattern, r, c)) dark = !dark;
                    modules[r][c] = dark ? 1 : 0;
                }
            }
            upward = !upward;
        }

        placeFormatBits(modules, size, maskPattern);
        return modules;
    }

    function penaltyScore(modules) {
        const size = modules.length;
        let penalty = 0;

        // 1. Rad- och kolumnsekvenser >= 5
        for (let r = 0; r < size; r++) {
            let runRow = 1, runCol = 1;
            for (let c = 1; c < size; c++) {
                if (modules[r][c] === modules[r][c - 1]) {
                    runRow++;
                    if (runRow === 5) penalty += 3;
                    else if (runRow > 5) penalty += 1;
                } else {
                    runRow = 1;
                }
                if (modules[c][r] === modules[c - 1][r]) {
                    runCol++;
                    if (runCol === 5) penalty += 3;
                    else if (runCol > 5) penalty += 1;
                } else {
                    runCol = 1;
                }
            }
        }

        // 2. 2x2-block
        let darkCount = 0;
        for (let r = 0; r < size; r++) {
            for (let c = 0; c < size; c++) {
                if (modules[r][c]) darkCount++;
                if (r < size - 1 && c < size - 1) {
                    const v = modules[r][c];
                    if (v === modules[r][c + 1] && v === modules[r + 1][c] && v === modules[r + 1][c + 1]) {
                        penalty += 3;
                    }
                }
            }
        }

        // 3. Balans mörkt/ljust
        const pct = (darkCount * 100) / (size * size);
        penalty += Math.floor(Math.abs(pct - 50) / 5) * 10;
        return penalty;
    }

    function generateQrMatrix(text) {
        const bytes = new TextEncoder().encode(text);
        let spec = null;
        for (let v = 1; v < VERSIONS_M.length; v++) {
            const candidate = VERSIONS_M[v];
            const capacity = candidate.blocks * candidate.dataPerBlock - 2;
            if (bytes.length <= capacity) {
                spec = candidate;
                break;
            }
        }
        if (!spec) {
            throw new Error("URL är för lång för QR-koden.");
        }

        const codewords = encodeBytesToCodewords(bytes, spec);
        const base = buildBaseMatrix(spec);

        let bestMatrix = null;
        let bestScore = Infinity;
        for (let mask = 0; mask < 8; mask++) {
            const candidate = placeDataAndMask(base, codewords, mask);
            const score = penaltyScore(candidate);
            if (score < bestScore) {
                bestScore = score;
                bestMatrix = candidate;
            }
        }
        return bestMatrix;
    }

    function createQrSvgElement(text, options = {}) {
        const matrix = generateQrMatrix(text);
        const size = matrix.length;
        const quietZone = 4;
        const total = size + quietZone * 2;
        const fg = options.fg || "#005192";
        const bg = options.bg || "#ffffff";

        const svgNS = "http://www.w3.org/2000/svg";
        const svg = document.createElementNS(svgNS, "svg");
        svg.setAttribute("viewBox", `0 0 ${total} ${total}`);
        svg.setAttribute("role", "img");
        svg.setAttribute("aria-label", `QR-kod för ${text}`);
        svg.classList.add("qr-svg");

        const bgRect = document.createElementNS(svgNS, "rect");
        bgRect.setAttribute("width", String(total));
        bgRect.setAttribute("height", String(total));
        bgRect.setAttribute("fill", bg);
        svg.appendChild(bgRect);

        let pathData = "";
        for (let r = 0; r < size; r++) {
            for (let c = 0; c < size; c++) {
                if (matrix[r][c]) {
                    pathData += `M${c + quietZone},${r + quietZone}h1v1h-1z`;
                }
            }
        }
        const path = document.createElementNS(svgNS, "path");
        path.setAttribute("d", pathData);
        path.setAttribute("fill", fg);
        svg.appendChild(path);

        return svg;
    }

    global.PoangjaktQR = {
        generateQrMatrix,
        createQrSvgElement
    };
})(typeof window !== "undefined" ? window : globalThis);
