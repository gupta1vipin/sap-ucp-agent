
import express from 'express';
import { GoogleGenAI } from "@google/genai";
import dotenv from 'dotenv';
import { searchProducts, addToCart, checkSapOAuthAndOcc } from './bridge_logic.mjs';

dotenv.config();
console.log("[DEBUG] GEMINI_API_KEY:", process.env.GEMINI_API_KEY ? process.env.GEMINI_API_KEY.slice(0,8) + '...' : 'NOT SET');
console.log("[DEBUG] GENAI_MODEL:", process.env.GENAI_MODEL);
const app = express();
app.use(express.json());
app.use(express.static('public'));

const genAI = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
const modelName = process.env.GENAI_MODEL || "gemini-2.5-flash-lite";
console.log("[DEBUG] Using Gemini model:", modelName);

// Background SAP connectivity check (OAuth + OCC ping). No Gemini usage.
let sapHealth = { ok: null, checkedAt: null };
async function refreshSapHealth() {
    sapHealth = await checkSapOAuthAndOcc();
    const status = sapHealth.ok ? 'OK' : 'FAIL';
    console.log(`[DEBUG] SAP health: ${status} @ ${sapHealth.checkedAt}`);
    if (!sapHealth.ok) {
        console.log('[DEBUG] SAP health error:', sapHealth.error);
    }
}
refreshSapHealth();
setInterval(refreshSapHealth, 15 * 60 * 1000);

app.get('/health/sap', (req, res) => {
    res.json(sapHealth);
});

app.post('/cart/add', async (req, res) => {
    const { sku, qty } = req.body || {};
    if (!sku || typeof sku !== 'string') {
        return res.status(400).json({ ok: false, error: 'Missing sku' });
    }
    const quantity = Number.isFinite(Number(qty)) ? Number(qty) : 1;
    try {
        await addToCart(sku, quantity);
        res.json({ ok: true, sku, qty: quantity });
    } catch (err) {
        const status = err?.response?.status;
        const details = err?.response?.data;
        res.status(500).json({
            ok: false,
            error: err?.message || String(err),
            status,
            details
        });
    }
});

app.post('/chat', async (req, res) => {
    const { message } = req.body;
    try {
        const rawMessage = typeof message === 'string' ? message : '';
        const userMessage = rawMessage.trim();

        const stripHtml = (value) => String(value ?? '').replace(/<[^>]*>/g, '').trim();
        const resolveImageUrl = (url) => {
            const u = String(url || '').trim();
            if (!u) return '';
            if (/^https?:\/\//i.test(u)) return u;
            if (u.startsWith('/')) return `${process.env.SAP_BASE_URL}${u}`;
            return u;
        };

        const extractSearchQuery = (text) => {
            const t = (text || '').trim();
            if (!t) return null;
            const patterns = [
                /^search\s*:\s*(.+)$/i,
                /^search\s+for\s+(.+)$/i,
                /^show\s+me\s+(.+)$/i,
                /^find\s+(.+)$/i,
                /^look\s+for\s+(.+)$/i,
                /^looking\s+for\s+(.+)$/i,
                /^i\s+(?:want|need)\s+(.+)$/i,
                /^can\s+you\s+(?:show|find)\s+me\s+(.+)$/i,
            ];
            for (const re of patterns) {
                const m = t.match(re);
                if (m && m[1]) {
                    const q = m[1].trim().replace(/["'`]/g, '').replace(/\s+/g, ' ');
                    return q.length >= 2 ? q.slice(0, 80) : null;
                }
            }
            return null;
        };

        const looksLikeFreeTextSearch = (text) => {
            const t = (text || '').trim();
            if (!t) return false;
            if (t.length < 2 || t.length > 80) return false;
            if (/[?]/.test(t)) return false;
            if (!/^[\p{L}\p{N}\s._-]+$/u.test(t)) return false;
            const lowered = t.toLowerCase();
            const nonSearch = new Set(['hi', 'hello', 'hey', 'thanks', 'thank you', 'ok', 'okay']);
            if (nonSearch.has(lowered)) return false;
            return true;
        };

        const extractAddSku = (text) => {
            const t = (text || '').trim();
            if (!t) return null;
            const m = t.match(/^add\s+(?:to\s+cart\s+)?([A-Za-z0-9_-]{2,})$/i);
            return m ? m[1] : null;
        };

        // Deterministic handling first (more reliable for demos + enables tiles without depending on AI formatting).
        const directSku = extractAddSku(userMessage);
        if (directSku) {
            await addToCart(directSku, 1);
            return res.json({ reply: `I've added item ${directSku} to your cart.`, products: null });
        }

        const directQuery = extractSearchQuery(userMessage);
        const queryToSearch = directQuery || (looksLikeFreeTextSearch(userMessage) ? userMessage : null);
        if (queryToSearch) {
            const products = await searchProducts(queryToSearch);
            const productsPayload = (products || []).map(p => ({
                code: p?.code || '',
                name: stripHtml(p?.name || p?.code || 'Product'),
                price: p?.price?.formattedValue || '',
                stock: p?.stock?.stockLevelStatus || '',
                image: resolveImageUrl(p?.images?.find(i => i?.url)?.url)
            })).filter(p => p.code);

            const finalReply = productsPayload.length
                ? `Here are the top results for “${queryToSearch}”.`
                : `I couldn't find products for “${queryToSearch}”. Try a different keyword.`;
            return res.json({ reply: finalReply, products: productsPayload });
        }

        // Otherwise use Gemini for general Q&A + routing hints.
        const prompt = [
            'You are a SAP Commerce Agent.',
            'If the user is asking to find products, respond with EXACTLY: SEARCH: <query>',
            'If the user is asking to add to cart and a SKU is present, respond with EXACTLY: ADD: <sku>',
            'Otherwise respond normally.',
            `User: ${userMessage}`
        ].join('\n');

        const response = await genAI.models.generateContent({
            model: modelName,
            contents: [{ role: "user", parts: [{ text: prompt }] }]
        });
        const aiText = (response.candidates?.[0]?.content?.parts?.[0]?.text || "").trim();

        let finalReply = aiText || "I didn't catch that — can you rephrase?";
        let productsPayload = null;

        if (aiText && /^SEARCH\s*:/i.test(aiText)) {
            const query = aiText.replace(/^SEARCH\s*:/i, '').trim();
            const products = await searchProducts(query);
            productsPayload = (products || []).map(p => ({
                code: p?.code || '',
                name: stripHtml(p?.name || p?.code || 'Product'),
                price: p?.price?.formattedValue || '',
                stock: p?.stock?.stockLevelStatus || '',
                image: resolveImageUrl(p?.images?.find(i => i?.url)?.url)
            })).filter(p => p.code);
            finalReply = productsPayload.length
                ? `Here are the top results for “${query}”.`
                : `I couldn't find products for “${query}”. Try a different keyword.`;
        } else if (aiText && /^ADD\s*:/i.test(aiText)) {
            const sku = aiText.replace(/^ADD\s*:/i, '').trim().replace(/[\[\]]/g, "");
            await addToCart(sku, 1);
            finalReply = `I've added item ${sku} to your cart.`;
        }
        res.json({ reply: finalReply, products: productsPayload });
    } catch (err) {
        res.status(500).json({ reply: "Error: " + (err?.message || String(err)) });
    }
});

const port = Number(process.env.PORT || 3000);
app.listen(port, () => console.log(`Store running at http://localhost:${port}`));
