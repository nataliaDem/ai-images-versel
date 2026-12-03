require("dotenv").config();

const {
    DeleteObjectCommand,
    GetObjectCommand,
    ListObjectsV2Command,
    PutObjectCommand,
    S3Client,
} = require("@aws-sdk/client-s3");
const { File } = require("node:buffer");
let sharp = null;

try {
    // eslint-disable-next-line global-require
    sharp = require("sharp");
} catch {}

if (typeof globalThis.File === "undefined") {
    globalThis.File = File;
}

const { toFile } = require("openai");
const OpenAI = require("openai").default;
const {
    getImageDimensions,
    getSizeForOrientation,
    runQueue,
} = require("../image-job-utils");

const fetch = (...args) =>
    import("node-fetch").then(({ default: nodeFetch }) => nodeFetch(...args));

const BAKERY_API_BASE_URL = process.env.BAKERY_API_BASE_URL || "";
const BAKERY_API_BASE_URL_PROD =
    process.env.BAKERY_API_BASE_URL_PROD || BAKERY_API_BASE_URL || "";
const BAKERY_API_BASE_URL_STAGE =
    process.env.BAKERY_API_BASE_URL_STAGE || BAKERY_API_BASE_URL_PROD || "";
const BULK_CONCURRENCY = Number(process.env.IMAGE_UI_BULK_CONCURRENCY || 4);
const OPENAI_IMAGE_MODEL = process.env.OPENAI_IMAGE_MODEL || "gpt-image-2";
const OPENAI_IMAGE_RATE_LIMIT_PER_MINUTE = Number(
    process.env.OPENAI_IMAGE_RATE_LIMIT_PER_MINUTE || 5,
);
const OPENAI_IMAGE_RATE_LIMIT_WINDOW_MS = Number(
    process.env.OPENAI_IMAGE_RATE_LIMIT_WINDOW_MS || 60_000,
);
const S3_BUCKET_NAME = process.env.S3_BUCKET_NAME || process.env.AWS_S3_BUCKET || "";
const S3_REGION = process.env.S3_REGION || "eu-central-1";
const SLACK_PREVIEW_MAX_SIZE = Number(
    process.env.SLACK_PREVIEW_MAX_SIZE || 512,
);
const SIZES = {
    horizontal: "1536x1024",
    square: "1024x1024",
    vertical: "1024x1536",
};

let cachedClient;
let cachedS3Client;
let imageEditRateLimiterQueue = Promise.resolve();
const imageEditStartedAt = [];

function sleep(ms) {
    return new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
}

async function waitForImageEditSlot() {
    if (OPENAI_IMAGE_RATE_LIMIT_PER_MINUTE <= 0) {
        return;
    }

    const reserveSlot = async () => {
        while (true) {
            const now = Date.now();

            while (
                imageEditStartedAt.length > 0 &&
                now - imageEditStartedAt[0] >= OPENAI_IMAGE_RATE_LIMIT_WINDOW_MS
            ) {
                imageEditStartedAt.shift();
            }

            if (imageEditStartedAt.length < OPENAI_IMAGE_RATE_LIMIT_PER_MINUTE) {
                imageEditStartedAt.push(Date.now());
                return;
            }

            const waitMs =
                OPENAI_IMAGE_RATE_LIMIT_WINDOW_MS - (now - imageEditStartedAt[0]) + 25;
            await sleep(Math.max(waitMs, 25));
        }
    };

    const slotPromise = imageEditRateLimiterQueue.then(reserveSlot);
    imageEditRateLimiterQueue = slotPromise.catch(() => {});
    await slotPromise;
}

function getOpenAIClient() {
    if (cachedClient) {
        return cachedClient;
    }

    if (!process.env.OPENAI_API_KEY) {
        throw new Error("OPENAI_API_KEY is not configured.");
    }

    cachedClient = new OpenAI({
        apiKey: process.env.OPENAI_API_KEY,
        fetch,
    });

    return cachedClient;
}

function getS3Client() {
    if (cachedS3Client) {
        return cachedS3Client;
    }

    if (!process.env.S3_ACCESS_KEY_ID || !process.env.S3_SECRET_ACCESS_KEY) {
        throw new Error("S3 credentials are not configured.");
    }

    if (!S3_BUCKET_NAME) {
        throw new Error("S3 bucket name is not configured.");
    }

    cachedS3Client = new S3Client({
        region: S3_REGION,
        credentials: {
            accessKeyId: process.env.S3_ACCESS_KEY_ID,
            secretAccessKey: process.env.S3_SECRET_ACCESS_KEY,
        },
    });

    return cachedS3Client;
}

function isS3Configured() {
    return Boolean(
        S3_BUCKET_NAME &&
            process.env.S3_ACCESS_KEY_ID &&
            process.env.S3_SECRET_ACCESS_KEY,
    );
}

function sendJson(res, statusCode, payload) {
    res.statusCode = statusCode;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.end(JSON.stringify(payload));
}

function sendBinary(res, statusCode, buffer, headers = {}) {
    res.statusCode = statusCode;
    Object.entries(headers).forEach(([key, value]) => {
        res.setHeader(key, value);
    });
    res.setHeader("Content-Length", buffer.length);
    res.end(buffer);
}

function readBody(req) {
    return new Promise((resolve, reject) => {
        let body = "";

        req.on("data", (chunk) => {
            body += chunk;

            if (body.length > 25 * 1024 * 1024) {
                reject(new Error("Request body is too large."));
                req.destroy();
            }
        });

        req.on("end", () => resolve(body));
        req.on("error", reject);
    });
}

async function readJsonBody(req) {
    const rawBody = await readBody(req);
    return JSON.parse(rawBody || "{}");
}

function normalizeCollection(payload) {
    if (Array.isArray(payload)) {
        return payload;
    }

    if (Array.isArray(payload?.results)) {
        return payload.results;
    }

    if (Array.isArray(payload?.data)) {
        return payload.data;
    }

    if (Array.isArray(payload?.items)) {
        return payload.items;
    }

    return [];
}

function normalizeTranslatedText(value) {
    if (typeof value === "string") {
        return value.trim();
    }

    if (!value || typeof value !== "object") {
        return "";
    }

    const entries = Object.entries(value).filter(([key, entryValue]) => {
        if (key.startsWith("_")) {
            return false;
        }

        return typeof entryValue === "string" && entryValue.trim();
    });

    if (entries.length === 0) {
        return "";
    }

    return String(entries[0][1]).trim();
}

function normalizeAppEnvironment(value) {
    return String(value || "").trim().toLowerCase() === "stage" ? "stage" : "production";
}

function getBakeryApiBaseUrl(environment) {
    const normalizedEnvironment = normalizeAppEnvironment(environment);
    const baseUrl =
        normalizedEnvironment === "stage"
            ? BAKERY_API_BASE_URL_STAGE
            : BAKERY_API_BASE_URL_PROD;

    if (!baseUrl) {
        throw new Error("Bakery API base URL is not configured.");
    }

    return baseUrl;
}

function getBakeryApiUrl(pathname, query = {}, environment = "prod") {
    const baseUrl = new URL(getBakeryApiBaseUrl(environment));
    const normalizedPath = pathname.startsWith("/") ? pathname : `/${pathname}`;
    const url = new URL(normalizedPath, baseUrl);

    Object.entries(query).forEach(([key, value]) => {
        if (value !== undefined && value !== null && value !== "") {
            url.searchParams.set(key, String(value));
        }
    });

    return url.toString();
}

async function fetchBakeryApiJson(pathname, query, environment = "prod", authHeader = "") {
    const headers = authHeader
        ? {
            Authorization: authHeader,
        }
        : undefined;
    const response = await fetch(getBakeryApiUrl(pathname, query, environment), {
        headers,
    });

    if (!response.ok) {
        throw new Error(`Bakery API request failed with status ${response.status}.`);
    }

    return response.json();
}

function normalizeImageUrl(url) {
    if (!url) {
        return "";
    }

    if (url.startsWith("//")) {
        return `https:${url}`;
    }

    return url;
}

function parseDataUrl(dataUrl) {
    const match = dataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);

    if (!match) {
        throw new Error("Invalid image format. Expected a base64 data URL.");
    }

    const [, mimeType, base64Data] = match;
    const buffer = Buffer.from(base64Data, "base64");

    return {
        mimeType,
        buffer,
        extension: mimeType.includes("png") ? "png" : "jpg",
    };
}

function slugifyFilename(name) {
    return String(name || "image")
        .replace(/\.[^.]+$/, "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/(^-|-$)/g, "")
        .slice(0, 80);
}

function normalizeS3KeyPart(value) {
    return String(value || "")
        .replace(/[^a-zA-Z0-9/_-]+/g, "-")
        .replace(/-+/g, "-")
        .replace(/(^-|-$)/g, "");
}

async function optimizeSlackPreviewBuffer(buffer, mimeType) {
    if (!sharp) {
        return {
            buffer,
            mimeType,
            extension: mimeType.includes("png") ? "png" : "jpg",
        };
    }

    const normalizedMimeType = String(mimeType || "").toLowerCase();
    const image = sharp(buffer, { animated: false, pages: 1 }).rotate();
    const metadata = await image.metadata();
    const resized = image.resize({
        width: SLACK_PREVIEW_MAX_SIZE,
        height: SLACK_PREVIEW_MAX_SIZE,
        fit: "inside",
        withoutEnlargement: true,
    });

    if (metadata.hasAlpha || normalizedMimeType.includes("png")) {
        return {
            buffer: await resized.png({
                compressionLevel: 9,
                palette: true,
                quality: 80,
            }).toBuffer(),
            mimeType: "image/png",
            extension: "png",
        };
    }

    return {
        buffer: await resized.jpeg({
            quality: 72,
            mozjpeg: true,
        }).toBuffer(),
        mimeType: "image/jpeg",
        extension: "jpg",
    };
}

async function uploadBufferToS3({ key, buffer, contentType }) {
    const client = getS3Client();
    const normalizedKey = key.replace(/^\/+/, "");

    await client.send(
        new PutObjectCommand({
            Bucket: S3_BUCKET_NAME,
            Key: normalizedKey,
            Body: buffer,
            ContentType: contentType,
        }),
    );

    return {
        bucket: S3_BUCKET_NAME,
        key: normalizedKey,
        s3Uri: `s3://${S3_BUCKET_NAME}/${normalizedKey}`,
        url: `https://${S3_BUCKET_NAME}.s3.${S3_REGION}.amazonaws.com/${normalizedKey}`,
    };
}

async function uploadSingleResultToS3({ imageDataUrl, filenameBase, bakeryId, environment }) {
    if (!imageDataUrl) {
        throw new Error("Single result image is required.");
    }

    const parsed = parseDataUrl(imageDataUrl);
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    const baseName = slugifyFilename(filenameBase || "generated-image") || "generated-image";
    const normalizedEnvironment = normalizeAppEnvironment(environment);
    const bakeryPrefix = bakeryId ? `${normalizeS3KeyPart(bakeryId)}/` : "";
    const key = `ai-images/${normalizedEnvironment}/${bakeryPrefix}${timestamp}-${baseName}.${parsed.extension}`;

    return uploadBufferToS3({
        key,
        buffer: parsed.buffer,
        contentType: parsed.mimeType,
    });
}

async function uploadBulkResultsToS3({ bakeryId, items, environment }) {
    if (!Array.isArray(items) || items.length === 0) {
        throw new Error("There are no generated bulk images to upload.");
    }
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    const normalizedEnvironment = normalizeAppEnvironment(environment);
    const bakeryPrefix = bakeryId ? `${normalizeS3KeyPart(bakeryId)}/` : "";
    const uploads = [];

    for (const item of items) {
        if (!item?.imageDataUrl) {
            continue;
        }

        const parsed = parseDataUrl(item.imageDataUrl);
        const baseName = slugifyFilename(item.name || item.id || "image") || "image";
        const productIdPrefix = item.id ? `${normalizeS3KeyPart(item.id)}-` : "";
        const key = `ai-images/${normalizedEnvironment}/${bakeryPrefix}${timestamp}-${productIdPrefix}${baseName}.${parsed.extension}`;

        // Sequential is fine here; typical batches are small and keeps memory/network calm.
        // If needed later we can make this concurrent.
        // eslint-disable-next-line no-await-in-loop
        const uploaded = await uploadBufferToS3({
            key,
            buffer: parsed.buffer,
            contentType: parsed.mimeType,
        });
        uploads.push({
            ...uploaded,
            id: item.id,
            name: item.name,
        });
    }

    return uploads;
}

async function uploadSlackPreviewToS3({
    imageDataUrl,
    imageUrl,
    filenameBase,
    bakeryId,
    environment,
    variant = "preview",
}) {
    if (!isS3Configured()) {
        return null;
    }

    const source = await getSourceImage({ imageDataUrl, imageUrl });
    const optimized = await optimizeSlackPreviewBuffer(source.buffer, source.mimeType);
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    const normalizedEnvironment = normalizeAppEnvironment(environment);
    const bakeryPrefix = bakeryId ? `${normalizeS3KeyPart(bakeryId)}/` : "";
    const baseName = slugifyFilename(filenameBase || variant || "preview") || "preview";
    const key =
        `ai-images/${normalizedEnvironment}/${bakeryPrefix}thumb/` +
        `${timestamp}-${variant}-${baseName}.${optimized.extension}`;

    return uploadBufferToS3({
        key,
        buffer: optimized.buffer,
        contentType: optimized.mimeType,
    });
}

async function resolveSlackImageUrl({
    imageDataUrl,
    imageUrl,
    filenameBase,
    bakeryId,
    environment,
    variant,
}) {
    if (imageUrl) {
        return normalizeImageUrl(imageUrl);
    }

    if (!imageDataUrl) {
        return "";
    }

    const uploaded = await uploadSlackPreviewToS3({
        imageDataUrl,
        filenameBase,
        bakeryId,
        environment,
        variant,
    });

    return uploaded?.url || "";
}

async function getSourceImage({ imageDataUrl, imageUrl }) {
    if (imageDataUrl) {
        return parseDataUrl(imageDataUrl);
    }

    if (imageUrl) {
        const response = await fetch(imageUrl);

        if (!response.ok) {
            throw new Error("Could not download the source image from the URL.");
        }

        const arrayBuffer = await response.arrayBuffer();
        const buffer = Buffer.from(arrayBuffer);
        const mimeType = response.headers.get("content-type") || "image/jpeg";

        if (!mimeType.startsWith("image/")) {
            throw new Error("The provided URL does not point to an image.");
        }

        return {
            mimeType,
            buffer,
            extension: mimeType.includes("png") ? "png" : "jpg",
        };
    }

    throw new Error("Source image is required.");
}

async function generateImage({
    imageDataUrl,
    imageUrl,
    prompt,
    preserveOrientation,
    targetOrientation,
}) {
    const source = await getSourceImage({ imageDataUrl, imageUrl });

    if (!prompt || !prompt.trim()) {
        throw new Error("Prompt is required.");
    }

    const size = getSizeForOrientation(
        getImageDimensions(source.buffer, source.mimeType),
        SIZES,
        preserveOrientation !== false,
        targetOrientation,
    );

    const imageFile = await toFile(source.buffer, `source.${source.extension}`, {
        type: source.mimeType,
    });

    await waitForImageEditSlot();

    const response = await getOpenAIClient().images.edit({
        model: OPENAI_IMAGE_MODEL,
        image: imageFile,
        prompt: prompt.trim(),
        size,
        quality: "medium",
    });

    const imageBase64 = response.data?.[0]?.b64_json;

    if (!imageBase64) {
        throw new Error("OpenAI Images API did not return an image.");
    }

    return {
        imageBase64,
        mimeType: "image/png",
        size,
    };
}

async function generateImageDataUrl(input) {
    const result = await generateImage(input);

    return {
        imageDataUrl: `data:${result.mimeType};base64,${result.imageBase64}`,
        size: result.size,
    };
}

async function generateBulkImages({ items, prompt, preserveOrientation, targetOrientation }) {
    if (!Array.isArray(items) || items.length === 0) {
        throw new Error("At least one product must be selected.");
    }

    if (!prompt || !prompt.trim()) {
        throw new Error("Prompt is required.");
    }

    const results = new Array(items.length);

    await runQueue(items.map((item, index) => ({ ...item, index })), BULK_CONCURRENCY, async (item) => {
        try {
            const generated = await generateImageDataUrl({
                imageUrl: item.imageUrl,
                prompt,
                preserveOrientation,
                targetOrientation,
            });

            results[item.index] = {
                id: item.id,
                name: item.name,
                imageUrl: item.imageUrl,
                imageDataUrl: generated.imageDataUrl,
                size: generated.size,
            };
        } catch (error) {
            results[item.index] = {
                id: item.id,
                name: item.name,
                imageUrl: item.imageUrl,
                error: error.message || "Failed to generate image.",
            };
        }
    });

    return results;
}

async function streamBulkImages({
    items,
    prompt,
    preserveOrientation,
    targetOrientation,
    onResult,
}) {
    if (!Array.isArray(items) || items.length === 0) {
        throw new Error("At least one product must be selected.");
    }

    if (!prompt || !prompt.trim()) {
        throw new Error("Prompt is required.");
    }

    const results = new Array(items.length);

    await runQueue(
        items.map((item, index) => ({ ...item, index })),
        BULK_CONCURRENCY,
        async (item) => {
            let result;

            try {
                const generated = await generateImageDataUrl({
                    imageUrl: item.imageUrl,
                    prompt,
                    preserveOrientation,
                    targetOrientation,
                });

                result = {
                    id: item.id,
                    name: item.name,
                    imageUrl: item.imageUrl,
                    imageDataUrl: generated.imageDataUrl,
                    size: generated.size,
                };
            } catch (error) {
                result = {
                    id: item.id,
                    name: item.name,
                    imageUrl: item.imageUrl,
                    error: error.message || "Failed to generate image.",
                };
            }

            results[item.index] = result;

            if (typeof onResult === "function") {
                await onResult({
                    index: item.index,
                    total: items.length,
                    result,
                });
            }
        },
    );

    return results;
}

function escapeZipFilename(name) {
    return (name || "image")
        .replace(/\.[^.]+$/, "")
        .replace(/[<>:"/\\|?*\x00-\x1F]+/g, "-")
        .replace(/\s+/g, "-")
        .replace(/-+/g, "-")
        .replace(/(^-|-$)/g, "")
        .slice(0, 80);
}

const crcTable = (() => {
    const table = new Uint32Array(256);

    for (let index = 0; index < 256; index += 1) {
        let crc = index;

        for (let bit = 0; bit < 8; bit += 1) {
            crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
        }

        table[index] = crc >>> 0;
    }

    return table;
})();

function crc32(buffer) {
    let crc = 0xffffffff;

    for (const byte of buffer) {
        crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
    }

    return (crc ^ 0xffffffff) >>> 0;
}

function dateToDos(date = new Date()) {
    const year = Math.max(1980, date.getFullYear());
    const dosTime =
        (date.getHours() << 11) |
        (date.getMinutes() << 5) |
        Math.floor(date.getSeconds() / 2);
    const dosDate =
        ((year - 1980) << 9) |
        ((date.getMonth() + 1) << 5) |
        date.getDate();

    return { dosTime, dosDate };
}

function createZipArchive(files) {
    const localParts = [];
    const centralParts = [];
    let offset = 0;

    files.forEach((file) => {
        const filenameBuffer = Buffer.from(file.name, "utf8");
        const dataBuffer = file.data;
        const crc = crc32(dataBuffer);
        const { dosTime, dosDate } = dateToDos();

        const localHeader = Buffer.alloc(30);
        localHeader.writeUInt32LE(0x04034b50, 0);
        localHeader.writeUInt16LE(20, 4);
        localHeader.writeUInt16LE(0, 6);
        localHeader.writeUInt16LE(0, 8);
        localHeader.writeUInt16LE(dosTime, 10);
        localHeader.writeUInt16LE(dosDate, 12);
        localHeader.writeUInt32LE(crc, 14);
        localHeader.writeUInt32LE(dataBuffer.length, 18);
        localHeader.writeUInt32LE(dataBuffer.length, 22);
        localHeader.writeUInt16LE(filenameBuffer.length, 26);
        localHeader.writeUInt16LE(0, 28);

        localParts.push(localHeader, filenameBuffer, dataBuffer);

        const centralHeader = Buffer.alloc(46);
        centralHeader.writeUInt32LE(0x02014b50, 0);
        centralHeader.writeUInt16LE(20, 4);
        centralHeader.writeUInt16LE(20, 6);
        centralHeader.writeUInt16LE(0, 8);
        centralHeader.writeUInt16LE(0, 10);
        centralHeader.writeUInt16LE(dosTime, 12);
        centralHeader.writeUInt16LE(dosDate, 14);
        centralHeader.writeUInt32LE(crc, 16);
        centralHeader.writeUInt32LE(dataBuffer.length, 20);
        centralHeader.writeUInt32LE(dataBuffer.length, 24);
        centralHeader.writeUInt16LE(filenameBuffer.length, 28);
        centralHeader.writeUInt16LE(0, 30);
        centralHeader.writeUInt16LE(0, 32);
        centralHeader.writeUInt16LE(0, 34);
        centralHeader.writeUInt16LE(0, 36);
        centralHeader.writeUInt32LE(0, 38);
        centralHeader.writeUInt32LE(offset, 42);

        centralParts.push(centralHeader, filenameBuffer);
        offset += localHeader.length + filenameBuffer.length + dataBuffer.length;
    });

    const centralDirectory = Buffer.concat(centralParts);
    const endRecord = Buffer.alloc(22);
    endRecord.writeUInt32LE(0x06054b50, 0);
    endRecord.writeUInt16LE(0, 4);
    endRecord.writeUInt16LE(0, 6);
    endRecord.writeUInt16LE(files.length, 8);
    endRecord.writeUInt16LE(files.length, 10);
    endRecord.writeUInt32LE(centralDirectory.length, 12);
    endRecord.writeUInt32LE(offset, 16);
    endRecord.writeUInt16LE(0, 20);

    return Buffer.concat([...localParts, centralDirectory, endRecord]);
}

function buildBulkArchive(items, options = {}) {
    if (!Array.isArray(items) || items.length === 0) {
        throw new Error("There are no generated images to archive.");
    }

    const seenNames = new Map();
    const folderName = escapeZipFilename(options.folderName || "generated-results");
    const folderPrefix = folderName ? `${folderName}/` : "";
    const files = items.map((item, index) => {
        const parsed = parseDataUrl(item.imageDataUrl || "");
        const baseName =
            escapeZipFilename(item.name || `image-${index + 1}`) || `image-${index + 1}`;
        const occurrence = (seenNames.get(baseName) || 0) + 1;
        seenNames.set(baseName, occurrence);
        const uniqueBaseName = occurrence === 1 ? baseName : `${baseName}-${occurrence}`;

        return {
            name: `${folderPrefix}${uniqueBaseName}.png`,
            data: parsed.buffer,
        };
    });

    return createZipArchive(files);
}

async function listBakeries(environment, authHeader = "") {
    const payload = await fetchBakeryApiJson(
        "/api/v1/store/bakeries/",
        undefined,
        environment,
        authHeader,
    );
    return normalizeCollection(payload).map((bakery) => ({
        id: bakery.id,
        name: bakery.name,
    }));
}

async function listCategories(bakeryId, environment, authHeader = "") {
    const payload = await fetchBakeryApiJson(
        `/api/bakeries/${bakeryId}/categories/`,
        undefined,
        environment,
        authHeader,
    );
    return normalizeCollection(payload).map((category) => ({
        id: category.id,
        name: normalizeTranslatedText(category.name) || String(category.id),
    }));
}

async function listProducts(bakeryId, categoryId, environment, authHeader = "") {
    const payload = await fetchBakeryApiJson(
        `/api/bakeries/${bakeryId}/product-types/for-bakery-admin/`,
        {
        limit: 1000,
        category_id: categoryId,
        },
        environment,
        authHeader,
    );

    return normalizeCollection(payload)
        .map((product) => ({
            id: product.id,
            name: normalizeTranslatedText(product.name) || String(product.id),
            imageUrl: normalizeImageUrl(product.image?.original || ""),
            // Id of the product picture in the gallery, used by the admin to replace it
            imageId: product.image?.id || null,
        }))
        .filter((product) => product.imageUrl);
}

async function getBakeryAdminInfo(environment, authHeader = "") {
    if (!authHeader) {
        throw new Error("Authorization token is required.");
    }

    return fetchBakeryApiJson("/api/users/bakery-admin-info/", undefined, environment, authHeader);
}

const SCENE_NAME_MAX_LENGTH = 60;
const SCENE_PROMPT_MAX_LENGTH = 10000;
const SCENE_PREVIEW_MAX_LENGTH = 200 * 1024;
const SCENES_PER_BAKERY_LIMIT = 50;

class AccessError extends Error {}

// Saved scenes are shared by all admins of a bakery: one JSON file per scene,
// so saving and deleting never overwrite other scenes
function getScenesPrefix(environment, bakeryId) {
    return `ai-scenes/${normalizeAppEnvironment(environment)}/${bakeryId}/`;
}

// The user may only work with scenes of the bakeries the Bakery API gives them
async function getAccessibleBakeryId({ bakeryId, environment, authHeader }) {
    const normalizedBakeryId = String(bakeryId || "").trim();

    if (!/^\d+$/.test(normalizedBakeryId)) {
        throw new Error("A valid bakeryId is required.");
    }

    let user;

    try {
        user = await getBakeryAdminInfo(environment, authHeader);
    } catch (error) {
        throw new AccessError(error.message);
    }

    const bakeries = Array.isArray(user?.bakeries) ? user.bakeries : [];

    if (!bakeries.some((bakery) => String(bakery.id) === normalizedBakeryId)) {
        throw new AccessError("You do not have access to this bakery.");
    }

    return { bakeryId: normalizedBakeryId, user };
}

async function readS3Json(key) {
    const response = await getS3Client().send(
        new GetObjectCommand({ Bucket: S3_BUCKET_NAME, Key: key }),
    );

    return JSON.parse(await response.Body.transformToString());
}

async function listScenes({ bakeryId, environment }) {
    const response = await getS3Client().send(
        new ListObjectsV2Command({
            Bucket: S3_BUCKET_NAME,
            Prefix: getScenesPrefix(environment, bakeryId),
        }),
    );
    const keys = (response.Contents || [])
        .map((item) => item.Key)
        .filter((key) => key.endsWith(".json"));
    const scenes = await Promise.all(keys.map((key) => readS3Json(key).catch(() => null)));

    return scenes
        .filter(Boolean)
        .sort((first, second) => String(first.createdAt).localeCompare(String(second.createdAt)));
}

function normalizeSceneName(value) {
    const name = String(value || "").trim();

    if (!name || name.length > SCENE_NAME_MAX_LENGTH) {
        throw new Error(`Scene name is required, up to ${SCENE_NAME_MAX_LENGTH} characters.`);
    }

    return name;
}

function normalizeSceneInput(scene) {
    const name = normalizeSceneName(scene?.name);
    const prompt = String(scene?.prompt || "").trim();
    const previewDataUrl = scene?.previewDataUrl || null;
    const [wall, table, stand] = [scene?.wall, scene?.table, scene?.stand].map((value) =>
        String(value || "").trim(),
    );

    if (!wall || !table || !stand) {
        throw new Error("Wall, table and stand are required.");
    }

    if (!prompt || prompt.length > SCENE_PROMPT_MAX_LENGTH) {
        throw new Error("Scene prompt is required.");
    }

    if (
        previewDataUrl &&
        (!/^data:image\/jpeg;base64,/.test(previewDataUrl) ||
            previewDataUrl.length > SCENE_PREVIEW_MAX_LENGTH)
    ) {
        throw new Error("Scene preview must be a small JPEG image.");
    }

    return { name, wall, table, stand, prompt, previewDataUrl };
}

async function saveScene({ bakeryId, environment, user, scene }) {
    const existingScenes = await listScenes({ bakeryId, environment });

    if (existingScenes.length >= SCENES_PER_BAKERY_LIMIT) {
        throw new Error(`A bakery can keep up to ${SCENES_PER_BAKERY_LIMIT} scenes.`);
    }

    const savedScene = {
        ...normalizeSceneInput(scene),
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        createdAt: new Date().toISOString(),
        createdBy: [user?.first_name, user?.last_name].filter(Boolean).join(" "),
    };

    await uploadBufferToS3({
        key: `${getScenesPrefix(environment, bakeryId)}${savedScene.id}.json`,
        buffer: Buffer.from(JSON.stringify(savedScene)),
        contentType: "application/json",
    });

    return savedScene;
}

function getSceneKey({ bakeryId, environment, sceneId }) {
    if (!/^[a-z0-9-]+$/.test(String(sceneId || ""))) {
        throw new Error("A valid scene id is required.");
    }

    return `${getScenesPrefix(environment, bakeryId)}${sceneId}.json`;
}

async function renameScene({ bakeryId, environment, sceneId, name }) {
    const key = getSceneKey({ bakeryId, environment, sceneId });
    const scene = { ...(await readS3Json(key)), name: normalizeSceneName(name) };

    await uploadBufferToS3({
        key,
        buffer: Buffer.from(JSON.stringify(scene)),
        contentType: "application/json",
    });

    return scene;
}

async function deleteScene({ bakeryId, environment, sceneId }) {
    await getS3Client().send(
        new DeleteObjectCommand({
            Bucket: S3_BUCKET_NAME,
            Key: getSceneKey({ bakeryId, environment, sceneId }),
        }),
    );
}

module.exports = {
    AccessError,
    buildBulkArchive,
    deleteScene,
    getAccessibleBakeryId,
    listScenes,
    renameScene,
    saveScene,
    generateBulkImages,
    streamBulkImages,
    generateImageDataUrl,
    getBakeryAdminInfo,
    isS3Configured,
    listBakeries,
    listCategories,
    listProducts,
    readJsonBody,
    resolveSlackImageUrl,
    sendBinary,
    sendJson,
    normalizeAppEnvironment,
    uploadBulkResultsToS3,
    uploadSingleResultToS3,
};
