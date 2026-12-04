require('dotenv').config({ path: require('path').resolve(__dirname, '../.env') });
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const nodemailer = require('nodemailer');
const { createClient } = require('@supabase/supabase-js');
const { OAuth2Client } = require('google-auth-library');
const jwt = require('jsonwebtoken');
const { verifyClerkToken } = require('./clerkAuth.cjs');
const chatSystem = require('./chatSystem.cjs');
const { createChatToken, hashChatToken, isUuid, loadRecentChatSummaries, normalizeDriverProfile, validateVisitorIdentity, validateVisitorMessage } = chatSystem;
const JWT_OPTIONS = { issuer: 'us-executive-api', audience: 'us-executive-users' };
const PRIVATE_DOCUMENT_LINK_TTL_SECONDS = 30 * 60;
const validator = require('validator');
const driverApplication = require('./driverApplication.cjs');
const { APPLICATION_STATUSES, BUCKET, DOCUMENTS, MAX_DOCUMENT_BYTES, getDocumentExtension, getDueExpiryReminders, secretsMatch, validateApplicationPayload, validateSessionId } = driverApplication;
const {
    bookingAdminEmail,
    bookingConfirmationEmail,
    contactAdminEmail,
    contactAutoReplyEmail
} = require('./emailTemplates');

// ─── Env validation ───────────────────────────────────────────────────────────
const JWT_SECRET     = process.env.JWT_SECRET;
// Keep the API allowlist aligned with the two admin accounts offered by the
// Executive Admin sign-in screen. ADMIN_EMAIL may add other managed accounts.
const ADMIN_EMAILS   = Array.from(new Set([
    'hassamazam999@gmail.com',
    'hello@us-executivetravel.com',
    ...(process.env.ADMIN_EMAIL || '').split(',').map(e => e.trim().toLowerCase()).filter(Boolean),
]));
const ADMIN_EMAIL    = ADMIN_EMAILS[0]; // kept for legacy compat
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID;

if (!JWT_SECRET || JWT_SECRET.length < 32) {
    console.error('CRITICAL: JWT_SECRET is missing or too short (min 32 chars).');
    process.exit(1);
}
if (!process.env.ADMIN_EMAIL) { console.error('CRITICAL: ADMIN_EMAIL not set.'); process.exit(1); }
if (!ADMIN_PASSWORD) { console.error('CRITICAL: ADMIN_PASSWORD not set.'); process.exit(1); }
if (!GOOGLE_CLIENT_ID){ console.error('CRITICAL: GOOGLE_CLIENT_ID not set.'); process.exit(1); }

const app  = express();
const PORT = process.env.PORT || 5000;
app.set('trust proxy', 1);

// ─── Security Headers (helmet) ────────────────────────────────────────────────
// FIX #5: Add all HTTP security headers
app.use(helmet({
    contentSecurityPolicy: {
        directives: {
            defaultSrc:     ["'self'"],
            scriptSrc:      ["'self'"],
            styleSrc:       ["'self'", "'unsafe-inline'"],
            imgSrc:         ["'self'", 'data:', 'https:'],
            connectSrc:     ["'self'"],
            frameSrc:       ["'none'"],
            objectSrc:      ["'none'"],
            upgradeInsecureRequests: [],
        },
    },
    hsts: { maxAge: 31536000, includeSubDomains: true, preload: true },
    frameguard: { action: 'deny' },
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
}));

// ─── CORS ─────────────────────────────────────────────────────────────────────
// FIX #8: Proper CORS with explicit allowed origins & localhost support
const ALLOWED_ORIGINS = (process.env.CORS_ORIGIN || 'http://localhost:5173')
    .split(',')
    .map(o => o.trim());

app.use(cors({
    origin: (origin, callback) => {
        // Allow requests with no origin (mobile apps, curl, server-to-server)
        if (!origin) return callback(null, true);
        if (ALLOWED_ORIGINS.includes(origin)) return callback(null, true);
        // Allow all local dev origins (e.g. localhost:5173, localhost:5183, 127.0.0.1)
        if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
            return callback(null, true);
        }
        // Gracefully disallow without triggering Express 500 unhandled error
        callback(null, false);
    },
    credentials: true,
    methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Chat-Token'],
}));

// ─── Body Parsers ─────────────────────────────────────────────────────────────
// Keep request bodies small; driver documents upload directly to private object storage.
app.use((req, res, next) => {
    express.json({ limit: '64kb' })(req, res, next);
});
app.use(express.urlencoded({ limit: '64kb', extended: true }));

// ─── Rate Limiters ────────────────────────────────────────────────────────────
// FIX #1 & #13: Per-route rate limiting

// Strict: login — 10 attempts per 15 min per IP
const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message: 'Too many login attempts. Try again in 15 minutes.' },
});

// Public forms — 20 per hour per IP (prevents spam flooding)
const formLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    max: 20,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message: 'Too many requests. Please try again later.' },
});

// Analytics — 5 per minute per IP
const analyticsLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 5,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message: 'Rate limit exceeded.' },
});

const chatStartLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 10, standardHeaders: true, legacyHeaders: false });
const chatReadLimiter = rateLimit({ windowMs: 60 * 1000, max: 60, standardHeaders: true, legacyHeaders: false });
const chatWriteLimiter = rateLimit({ windowMs: 60 * 1000, max: 20, standardHeaders: true, legacyHeaders: false });

// ─── Auth Middleware ──────────────────────────────────────────────────────────
async function getClerkEmail(claims) {
    if (claims?.sub && process.env.CLERK_SECRET_KEY) {
        try {
            const response = await fetch(`https://api.clerk.com/v1/users/${encodeURIComponent(claims.sub)}`, {
                headers: { Authorization: `Bearer ${process.env.CLERK_SECRET_KEY}` },
                signal: AbortSignal.timeout(5000),
            });
            if (response.ok) {
                const user = await response.json();
                if (user.id === claims.sub) {
                    const primary = user.email_addresses?.find((item) => item.id === user.primary_email_address_id);
                    return (primary?.email_address || '').toLowerCase();
                }
            }
        } catch (error) {
            console.warn('Clerk API lookup failed:', error.message);
        }
    }
    return claims?.email_verified === true ? String(claims.email || claims.primary_email || '').toLowerCase() : null;
}

const authenticateAdmin = async (req, res, next) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
        return res.status(401).json({ success: false, message: 'Unauthorized' });
    }
    const token = authHeader.slice(7);
    try {
        const decoded = jwt.verify(token, JWT_SECRET, { ...JWT_OPTIONS, algorithms: ['HS256'] });
        if (decoded.role === 'admin' && ADMIN_EMAILS.includes(String(decoded.email || '').toLowerCase())) {
            req.admin = decoded;
            return next();
        }
    } catch {
        // Continue with verified Clerk authentication.
    }
    try {
        const claims = await verifyClerkToken(token);
        const email = await getClerkEmail(claims);
        if (email && ADMIN_EMAILS.includes(email)) {
            req.admin = { role: 'admin', email };
            return next();
        }
    } catch {
        // Invalid or expired token.
    }
    return res.status(401).json({ success: false, message: 'Invalid or expired token' });
};


// User authentication supporting Clerk tokens, Admin tokens, and verified email
const authenticateUser = async (req, res, next) => {
    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith('Bearer ')) {
        return res.status(401).json({ success: false, message: 'Authentication required to view your portal.' });
    }
    const token = authHeader.slice(7);
    let userEmail = null;
    try {
        const claims = jwt.verify(token, JWT_SECRET, { ...JWT_OPTIONS, algorithms: ['HS256'] });
        if (['admin', 'user'].includes(claims.role)) userEmail = String(claims.email || '').toLowerCase();
    } catch {
        try {
            const claims = await verifyClerkToken(token);
            userEmail = await getClerkEmail(claims);
        } catch {
            // Invalid or expired token.
        }
    }
    if (!userEmail) return res.status(401).json({ success: false, message: 'Authentication required to view your portal.' });
    req.user = { email: userEmail };
    return next();
};

// ─── Input Sanitizer ─────────────────────────────────────────────────────────
// FIX #9: Strip HTML/script tags from all string inputs
function sanitize(str) {
    if (typeof str !== 'string') return '';
    return validator.escape(str.trim()).slice(0, 2000);
}

function sanitizeEmail(str) {
    const e = typeof str === 'string' ? str.trim().toLowerCase() : '';
    return validator.isEmail(e) ? e : null;
}

function sanitizePhone(str) {
    if (typeof str !== 'string') return '';
    // Allow digits, spaces, +, -, (, )
    return str.replace(/[^\d\s+\-().]/g, '').slice(0, 20);
}

// ─── Request Logger (dev only, no body) ──────────────────────────────────────
// FIX #17: Never log request body (avoids password in logs)
if (process.env.NODE_ENV !== 'production') {
    app.use((req, res, next) => {
        console.log(`${new Date().toISOString()} ${req.method} ${req.url}`);
        next();
    });
}

// ─── Supabase ─────────────────────────────────────────────────────────────────
const supabaseUrl = process.env.VITE_SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
let supabase = null;
if (supabaseUrl && supabaseKey) {
    supabase = createClient(supabaseUrl, supabaseKey, { auth: { autoRefreshToken: false, persistSession: false } });
    console.log('Supabase connected.');
} else {
    console.warn('WARNING: Supabase persistence is disabled. Set VITE_SUPABASE_URL and the server-only SUPABASE_SERVICE_ROLE_KEY.');
}

// ─── Google OAuth Client ─────────────────────────────────────────────────────
const googleClient = new OAuth2Client(GOOGLE_CLIENT_ID);

// ─── SMTP Transporter ─────────────────────────────────────────────────────────
const smtpPort = parseInt(process.env.SMTP_PORT || '587');
const transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST || 'smtp.exchange2019.ionos.co.uk',
    port: smtpPort,
    secure: smtpPort === 465,
    auth: {
        user: process.env.EMAIL_USER,
        pass: process.env.EMAIL_PASS,
    },
    tls: { rejectUnauthorized: true },
});

// ═══════════════════════════════════════════════════════════════════════════════
// PUBLIC ROUTES
// ═══════════════════════════════════════════════════════════════════════════════

// ─── Analytics ───────────────────────────────────────────────────────────────
app.post('/api/track-visit', analyticsLimiter, async (req, res) => {
    try {
        if (!supabase) return res.status(200).json({ success: true });
        const { data, error } = await supabase
            .from('analytics').select('value').eq('metric', 'page_views').single();
        if (!error && data) {
            await supabase.from('analytics').update({ value: data.value + 1 }).eq('metric', 'page_views');
        } else if (error?.code === 'PGRST116') {
            await supabase.from('analytics').insert({ metric: 'page_views', value: 1 });
        }
        res.status(200).json({ success: true });
    } catch {
        res.status(200).json({ success: true });
    }
});

app.get('/api/drivers', async (_req, res) => {
    if (!supabase) return res.status(200).json({ success: true, drivers: [] });
    try {
        const { data, error } = await supabase.from('driver_profiles')
            .select('id,display_name,headline,bio,base_location,photo_url,vehicle,services')
            .eq('status', 'active').eq('is_public', true).order('display_name');
        if (error) throw error;
        return res.status(200).json({ success: true, drivers: data || [] });
    } catch (error) {
        console.error('Could not load public driver profiles:', error.message);
        return res.status(503).json({ success: false, drivers: [], message: 'Driver profiles are temporarily unavailable.' });
    }
});

app.post('/api/chat/conversations', chatStartLimiter, async (req, res) => {
    const type = req.body?.type;
    const driverProfileId = req.body?.driverProfileId;
    if (!['support', 'driver'].includes(type)) return res.status(400).json({ success: false, message: 'Choose support or a driver chat.' });
    if ((type === 'driver' && !isUuid(driverProfileId)) || (type === 'support' && driverProfileId)) {
        return res.status(400).json({ success: false, message: 'The chat destination is invalid.' });
    }
    const identityResult = validateVisitorIdentity({ name: req.body?.name, email: req.body?.email });
    if (identityResult.error) return res.status(400).json({ success: false, message: identityResult.error });
    if (!supabase) return res.status(503).json({ success: false, message: 'Chat is temporarily unavailable. Please call 07412 671467.' });
    try {
        if (type === 'driver') {
            const { data: profile, error: profileError } = await supabase.from('driver_profiles')
                .select('id').eq('id', driverProfileId).eq('status', 'active').eq('is_public', true).maybeSingle();
            if (profileError) throw profileError;
            if (!profile) return res.status(404).json({ success: false, message: 'That driver is no longer available for chat.' });
        }
        const chatToken = createChatToken();
        const { data: conversation, error } = await supabase.from('chat_conversations').insert({
            conversation_type: type,
            driver_profile_id: type === 'driver' ? driverProfileId : null,
            visitor_name: identityResult.identity.name,
            visitor_email: identityResult.identity.email,
            visitor_token_hash: hashChatToken(chatToken),
        }).select('id,status,conversation_type,driver_profile_id,visitor_name,created_at').single();
        if (error) throw error;
        return res.status(201).json({ success: true, conversation, chatToken });
    } catch (error) {
        console.error('Could not create chat conversation:', error.message);
        return res.status(503).json({ success: false, message: 'Chat is temporarily unavailable. Please call 07412 671467.' });
    }
});

app.get('/api/chat/conversations/:id/messages', chatReadLimiter, async (req, res) => {
    const tokenHash = hashChatToken(req.get('X-Chat-Token'));
    if (!isUuid(req.params.id) || !tokenHash) return res.status(401).json({ success: false, message: 'This chat session is invalid.' });
    if (!supabase) return res.status(503).json({ success: false, message: 'Chat is temporarily unavailable.' });
    try {
        const { data: conversation, error: conversationError } = await supabase.from('chat_conversations')
            .select('id,status').eq('id', req.params.id).eq('visitor_token_hash', tokenHash).maybeSingle();
        if (conversationError) throw conversationError;
        if (!conversation) return res.status(404).json({ success: false, message: 'Chat session not found.' });
        const { data: messages, error } = await supabase.from('chat_messages')
            .select('id,sender_role,body,created_at').eq('conversation_id', conversation.id)
            .order('created_at', { ascending: true }).limit(250);
        if (error) throw error;
        return res.status(200).json({ success: true, conversation: { id: conversation.id, status: conversation.status }, messages: messages || [] });
    } catch (error) {
        console.error('Could not load chat messages:', error.message);
        return res.status(503).json({ success: false, message: 'Chat messages could not be loaded.' });
    }
});

app.post('/api/chat/conversations/:id/messages', chatWriteLimiter, async (req, res) => {
    const tokenHash = hashChatToken(req.get('X-Chat-Token'));
    const body = validateVisitorMessage(req.body?.body);
    if (!isUuid(req.params.id) || !tokenHash) return res.status(401).json({ success: false, message: 'This chat session is invalid.' });
    if (!body) return res.status(400).json({ success: false, message: 'Write a message up to 2,000 characters.' });
    if (!supabase) return res.status(503).json({ success: false, message: 'Chat is temporarily unavailable.' });
    try {
        const { data: conversation, error: conversationError } = await supabase.from('chat_conversations')
            .select('id,status').eq('id', req.params.id).eq('visitor_token_hash', tokenHash).maybeSingle();
        if (conversationError) throw conversationError;
        if (!conversation) return res.status(404).json({ success: false, message: 'Chat session not found.' });
        if (conversation.status !== 'open') return res.status(409).json({ success: false, message: 'This chat is closed.' });
        const { error: insertError } = await supabase.from('chat_messages').insert({ conversation_id: conversation.id, sender_role: 'visitor', body });
        if (insertError) throw insertError;
        const { error: updateError } = await supabase.from('chat_conversations').update({ last_message_at: new Date().toISOString() }).eq('id', conversation.id);
        if (updateError) throw updateError;
        return res.status(201).json({ success: true });
    } catch (error) {
        console.error('Could not send chat message:', error.message);
        return res.status(503).json({ success: false, message: 'Your message could not be sent.' });
    }
});

// ─── Booking ─────────────────────────────────────────────────────────────────
app.post('/api/book', formLimiter, async (req, res) => {
    try {
        // FIX #9: Sanitize all inputs
        const name         = sanitize(req.body.name);
        const email        = sanitizeEmail(req.body.email);
        const phone        = sanitizePhone(req.body.phone);
        const isReturn     = Boolean(req.body.isReturn);
        const pickup       = sanitize(req.body.pickup);
        const dropoff      = sanitize(req.body.dropoff);
        const date         = sanitize(req.body.date);
        const time         = sanitize(req.body.time);
        const returnDate   = sanitize(req.body.returnDate);
        const returnTime   = sanitize(req.body.returnTime);
        const passengers   = sanitize(String(req.body.passengers || '1'));
        const vehicleClass = sanitize(req.body.vehicleClass);
        const notes        = sanitize(req.body.notes);

        if (!name || !email || !phone || !pickup || !dropoff || !date || !time) {
            return res.status(400).json({ success: false, message: 'Required fields missing.' });
        }

        let bookingId = null;
        if (supabase) {
            const { data: inserted, error: dbError } = await supabase.from('bookings').insert([{
                name, email, phone, pickup, dropoff, date, time,
                return_date: isReturn ? returnDate : null,
                return_time: isReturn ? returnTime : null,
                passengers, vehicle_class: vehicleClass, status: 'Pending',
            }]).select('id').single();
            if (dbError) {
                console.warn('Supabase Warning:', dbError.message);
            } else if (inserted) {
                bookingId = inserted.id;
            }
        }

        const receiver  = process.env.EMAIL_RECEIVER || 'hello@us-executivetravel.com';
        const sender    = process.env.EMAIL_USER     || 'hello@us-executivetravel.com';
        const emailData = { name, email, phone, pickup, dropoff, date, time, returnDate, returnTime, passengers, vehicleClass, notes, isReturn };
        let mailError   = null;

        try {
            await transporter.sendMail({
                from: `"US Executive Travel" <${sender}>`, to: receiver, replyTo: email,
                subject: `🚗 NEW BOOKING: ${isReturn ? 'Return' : 'One-Way'} — ${name} | ${date}`,
                html: bookingAdminEmail(emailData),
            });
            console.log(`Booking email → ${receiver}`);
        } catch (err) {
            console.error('Booking admin mail FAILED:', err.code, err.response || err.message);
            mailError = err;
        }

        if (email) {
            try {
                await transporter.sendMail({
                    from: `"US Executive Travel" <${sender}>`, to: email,
                    subject: `Your Booking is Confirmed — US Executive Travel`,
                    html: bookingConfirmationEmail(emailData),
                });
                console.log(`Booking confirmation → ${email}`);
            } catch (err) {
                console.error('Booking confirmation mail FAILED:', err.code, err.response || err.message);
            }
        }

        res.status(200).json({ success: true, message: 'Request received successfully.', id: bookingId, emailSent: !mailError });
    } catch (error) {
        console.error(error);
        res.status(500).json({ success: false, message: 'Failed to submit request.' });
    }
});

// ─── Contact ─────────────────────────────────────────────────────────────────
app.post('/api/contact', formLimiter, async (req, res) => {
    try {
        const name    = sanitize(req.body.name);
        const email   = sanitizeEmail(req.body.email);
        const phone   = sanitizePhone(req.body.phone);
        const message = sanitize(req.body.message);

        if (!name || !email || !phone || !message) {
            return res.status(400).json({ success: false, message: 'Required fields missing.' });
        }

        if (supabase) {
            const { error: dbError } = await supabase.from('messages').insert([{ name, email, phone, message }]);
            if (dbError) console.warn('Supabase Warning:', dbError.message);
        }

        const receiver  = process.env.EMAIL_RECEIVER || 'hello@us-executivetravel.com';
        const sender    = process.env.EMAIL_USER     || 'hello@us-executivetravel.com';
        const emailData = { name, email, phone, message };
        let mailError   = null;

        try {
            await transporter.sendMail({
                from: `"US Executive Travel" <${sender}>`, to: receiver, replyTo: email,
                subject: `✉️ New Message from ${name}`,
                html: contactAdminEmail(emailData),
            });
            console.log(`Contact email → ${receiver}`);
        } catch (err) {
            console.error('Contact admin mail FAILED:', err.code, err.response || err.message);
            mailError = err;
        }

        if (email) {
            try {
                await transporter.sendMail({
                    from: `"US Executive Travel" <${sender}>`, to: email,
                    subject: `We received your message — US Executive Travel`,
                    html: contactAutoReplyEmail(emailData),
                });
                console.log(`Contact confirmation → ${email}`);
            } catch (err) {
                console.error('Contact confirmation mail FAILED:', err.code, err.response || err.message);
            }
        }

        res.status(200).json({ success: true, message: 'Message sent successfully.', emailSent: !mailError });
    } catch (error) {
        console.error(error);
        res.status(500).json({ success: false, message: 'Failed to send message.' });
    }
});

// ─── Driver Application ───────────────────────────────────────────────────────
app.post('/api/apply/upload-url', formLimiter, async (req, res) => {
    const { sessionId, documentType, mimeType, size } = req.body || {};
    const extension = getDocumentExtension(documentType, mimeType);
    if (!validateSessionId(sessionId) || !extension || !Number.isSafeInteger(size) || size < 1 || size > MAX_DOCUMENT_BYTES) {
        return res.status(400).json({ success: false, message: 'Choose a PDF, JPG or PNG document up to 8 MB.' });
    }
    if (!supabase) return res.status(503).json({ success: false, message: 'Secure document storage is not configured.' });

    const path = `applications/${sessionId}/${documentType}.${extension}`;
    try {
        const { data, error } = await supabase.storage.from(BUCKET).createSignedUploadUrl(path);
        if (error || !data?.token) throw error || new Error('Upload URL could not be created.');
        return res.status(200).json({ success: true, path: data.path, token: data.token });
    } catch (error) {
        console.error('Could not create a driver document upload URL:', error.message);
        return res.status(503).json({ success: false, message: 'Secure document storage is unavailable. Please try again later.' });
    }
});

app.post('/api/apply', formLimiter, async (req, res) => {
    const validation = validateApplicationPayload(req.body);
    if (validation.error) return res.status(400).json({ success: false, message: validation.error });
    if (!supabase) return res.status(503).json({ success: false, message: 'Applications are temporarily unavailable. Please contact our team.' });

    const { application, uploadSessionId } = validation;
    const documentEntries = Object.entries(application.documents);
    try {
        if (documentEntries.length) {
            const folder = `applications/${uploadSessionId}`;
            const { data: objects, error: listError } = await supabase.storage.from(BUCKET).list(folder, { limit: 20 });
            if (listError) throw listError;
            const uploadedNames = new Set((objects || []).map((object) => object.name));
            const missingUpload = documentEntries.some(([key, document]) => !uploadedNames.has(`${key}.${getDocumentExtension(key, document.mimeType)}`));
            if (missingUpload) return res.status(400).json({ success: false, message: 'One or more documents have not finished uploading. Please retry.' });
        }

        const { personal } = application;
        const vehicleLabel = [application.vehicle.make, application.vehicle.model, application.vehicle.year].filter(Boolean).join(' ') || 'Vehicle not yet selected';
        const initialStatus = personal.licensedByRbbc === 'Yes' ? 'Application Received' : 'Pending Licensing Approval';
        const { data: inserted, error: insertError } = await supabase.from('drivers').insert([{
            name: personal.fullName,
            email: personal.email,
            phone: personal.phone,
            license: personal.driverLicenceNumber || '',
            vehicle: vehicleLabel,
            experience: application.experience,
            document: null,
            application_data: application,
            application_status: initialStatus,
            availability_status: 'unavailable',
        }]).select('id').single();
        if (insertError || !inserted) throw insertError || new Error('Application record could not be created.');

        const from = process.env.EMAIL_USER || 'hello@us-executivetravel.com';
        const applicationId = inserted.id;
        const mailResults = await Promise.allSettled([
            transporter.sendMail({
                from: `US Executive Travel <${from}>`, to: process.env.EMAIL_RECEIVER || 'hello@us-executivetravel.com', replyTo: personal.email,
                subject: `New driver application #${applicationId}`,
                text: [
                    'A new driver application has been received.',
                    `Applicant: ${personal.fullName}`, `Email: ${personal.email}`, `Phone: ${personal.phone}`,
                    `Application status: ${initialStatus}`, '',
                    'Uploaded documents are stored privately and are not attached to this email.',
                    'Sign in to review the application: https://us-executivetravel.com/admin',
                ].join('\n'),
            }),
            transporter.sendMail({
                from: `US Executive Travel <${from}>`, to: personal.email,
                subject: 'We received your driver application',
                text: [
                    `Hello ${personal.fullName},`, '',
                    `We have received your application (reference #${applicationId}).`,
                    `Current status: ${initialStatus}.`,
                    'Our management team will review your information and contact you about next steps.',
                    'Registering interest does not guarantee work or approval as a driver.', '', 'US Executive Travels',
                ].join('\n'),
            }),
        ]);
        const emailSent = mailResults.every((result) => result.status === 'fulfilled');
        if (!emailSent) console.error('One or more driver application acknowledgement emails failed.');
        return res.status(200).json({ success: true, applicationId, applicationStatus: initialStatus, emailSent });
    } catch (error) {
        console.error('Driver application processing failed:', error.message);
        return res.status(500).json({ success: false, message: 'The application could not be saved. Please try again or contact our team.' });
    }
});

app.get('/api/cron/driver-expiry-reminders', async (req, res) => {
    const expected = process.env.CRON_SECRET;
    const provided = typeof req.headers.authorization === 'string' && req.headers.authorization.startsWith('Bearer ')
        ? req.headers.authorization.slice(7)
        : '';
    if (!expected) return res.status(503).json({ success: false, message: 'Reminder schedule is not configured.' });
    if (!secretsMatch(expected, provided)) return res.status(401).json({ success: false, message: 'Unauthorized.' });
    if (!supabase) return res.status(503).json({ success: false, message: 'Database connection is not configured.' });

    try {
        const today = new Date().toISOString().slice(0, 10);
        const groups = new Map();
        for (let offset = 0; ; offset += 500) {
            const { data: drivers, error } = await supabase.from('drivers')
                .select('id,name,email,application_status,application_data')
                .range(offset, offset + 499);
            if (error) throw error;
            for (const driver of drivers || []) {
                if (!driver.email || ['Rejected', 'Inactive'].includes(driver.application_status)) continue;
                for (const reminder of getDueExpiryReminders(driver, today)) {
                    const key = `${driver.id}:${reminder.daysBefore}`;
                    const group = groups.get(key) || { driver, daysBefore: reminder.daysBefore, reminders: [] };
                    group.reminders.push(reminder);
                    groups.set(key, group);
                }
            }
            if (!drivers || drivers.length < 500) break;
        }

        let sent = 0;
        for (const group of groups.values()) {
            const pending = [];
            for (const reminder of group.reminders) {
                const { data: existing, error } = await supabase.from('driver_expiry_reminders')
                    .select('driver_id')
                    .eq('driver_id', String(group.driver.id))
                    .eq('document_key', reminder.key)
                    .eq('expiry_date', reminder.expiryDate)
                    .eq('days_before', reminder.daysBefore)
                    .maybeSingle();
                if (error) throw error;
                if (!existing) pending.push(reminder);
            }
            if (!pending.length) continue;

            const list = pending.map((reminder) => `- ${reminder.label}: ${reminder.expiryDate} (${reminder.daysBefore} days away)`).join('\n');
            const from = `US Executive Travel <${process.env.EMAIL_USER || 'hello@us-executivetravel.com'}>`;
            const results = await Promise.allSettled([
                transporter.sendMail({
                    from, to: group.driver.email,
                    subject: `Driver document expiry reminder — ${group.daysBefore} days`,
                    text: `Hello ${group.driver.name},\n\nThe following driver or vehicle document(s) are due to expire in ${group.daysBefore} days:\n\n${list}\n\nPlease contact management to provide updated documents through the secure application process. Do not email medical reports or Enhanced DBS certificates.\n\nUS Executive Travels`,
                }),
                transporter.sendMail({
                    from, to: process.env.EMAIL_RECEIVER || 'hello@us-executivetravel.com',
                    subject: `Driver document expiry — ${group.driver.name} (${group.daysBefore} days)`,
                    text: [`Driver: ${group.driver.name} (#${group.driver.id})`, `Email: ${group.driver.email}`, '', list, '', 'Review the record in the authorised admin area: https://us-executivetravel.com/admin'].join('\n'),
                }),
            ]);
            if (results.some((result) => result.status !== 'fulfilled')) continue;
            const { error: recordError } = await supabase.from('driver_expiry_reminders').upsert(
                pending.map((reminder) => ({
                    driver_id: String(group.driver.id), document_key: reminder.key,
                    expiry_date: reminder.expiryDate, days_before: reminder.daysBefore,
                })),
                { onConflict: 'driver_id,document_key,expiry_date,days_before', ignoreDuplicates: true },
            );
            if (recordError) throw recordError;
            sent += pending.length;
        }
        return res.status(200).json({ success: true, remindersSent: sent });
    } catch (error) {
        console.error('Driver expiry reminder run failed:', error.message);
        return res.status(500).json({ success: false, message: 'Reminder run failed.' });
    }
});

// ═══════════════════════════════════════════════════════════════════════════════
// AUTH ROUTES
// ═══════════════════════════════════════════════════════════════════════════════

// Registration is handled by Clerk; this legacy endpoint must never mint tokens.
app.post('/api/admin/signup', (_req, res) => res.status(410).json({ success: false, message: 'Use the identity provider to sign up.' }));

// ─── Admin Login ──────────────────────────────────────────────────────────────
// FIX #7 & #17: No longer logs req.body; FIX #1: rate limited
app.post('/api/admin/login', loginLimiter, (req, res) => {
    const email    = sanitizeEmail(req.body.email);
    const password = typeof req.body.password === 'string' ? req.body.password : '';

    if (!email || !password) {
        return res.status(400).json({ success: false, message: 'Email and password required.' });
    }

    if (ADMIN_EMAILS.includes(email.toLowerCase()) && password === ADMIN_PASSWORD) {
        const token = jwt.sign({ role: 'admin', email }, JWT_SECRET, { expiresIn: '8h', ...JWT_OPTIONS });
        return res.status(200).json({ token, role: 'admin', success: true });
    }

    // FIX: consistent timing to prevent user enumeration
    res.status(401).json({ success: false, message: 'Invalid credentials' });
});

// ─── Google Login ─────────────────────────────────────────────────────────────
app.post('/api/admin/google-login', loginLimiter, async (req, res) => {
    const credential = req.body.credential;
    if (!credential || typeof credential !== 'string') {
        return res.status(400).json({ success: false, message: 'Missing credential.' });
    }
    try {
        const ticket  = await googleClient.verifyIdToken({ idToken: credential, audience: GOOGLE_CLIENT_ID });
        const payload = ticket.getPayload();
        const email   = payload['email'];
        const role    = (ADMIN_EMAILS.includes(email.toLowerCase())) ? 'admin' : 'user';
        const token   = jwt.sign({ role, email }, JWT_SECRET, { expiresIn: '8h', ...JWT_OPTIONS });
        res.status(200).json({
            success: true, token, role,
            user: { name: payload['name'], email: payload['email'], picture: payload['picture'] },
        });
    } catch {
        res.status(400).json({ success: false, message: 'Invalid Google token.' });
    }
});

// ═══════════════════════════════════════════════════════════════════════════════
// ADMIN PROTECTED ROUTES
// ═══════════════════════════════════════════════════════════════════════════════

app.get('/api/admin/driver-profiles', authenticateAdmin, async (_req, res) => {
    if (!supabase) return res.status(503).json({ success: false, message: 'Database connection is not configured.' });
    try {
        const { data, error } = await supabase.from('driver_profiles').select('*').order('created_at', { ascending: false });
        if (error) throw error;
        return res.status(200).json({ success: true, profiles: data || [] });
    } catch (error) {
        console.error('Could not load driver profiles:', error.message);
        return res.status(500).json({ success: false, message: 'Driver profiles could not be loaded.' });
    }
});

app.post('/api/admin/driver-profiles', authenticateAdmin, async (req, res) => {
    const validation = normalizeDriverProfile(req.body);
    if (validation.error) return res.status(400).json({ success: false, message: validation.error });
    if (!supabase) return res.status(503).json({ success: false, message: 'Database connection is not configured.' });
    try {
        const { data, error } = await supabase.from('driver_profiles').insert(validation.profile).select('*').single();
        if (error) throw error;
        return res.status(201).json({ success: true, profile: data });
    } catch (error) {
        console.error('Could not create driver profile:', error.message);
        return res.status(500).json({ success: false, message: 'Driver profile could not be created.' });
    }
});

app.patch('/api/admin/driver-profiles/:id', authenticateAdmin, async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid driver profile ID.' });
    const validation = normalizeDriverProfile(req.body);
    if (validation.error) return res.status(400).json({ success: false, message: validation.error });
    if (!supabase) return res.status(503).json({ success: false, message: 'Database connection is not configured.' });
    try {
        const { data, error } = await supabase.from('driver_profiles').update({ ...validation.profile, updated_at: new Date().toISOString() })
            .eq('id', req.params.id).select('*').single();
        if (error) throw error;
        return res.status(200).json({ success: true, profile: data });
    } catch (error) {
        console.error('Could not update driver profile:', error.message);
        return res.status(500).json({ success: false, message: 'Driver profile could not be updated.' });
    }
});

app.get('/api/admin/chats', authenticateAdmin, async (req, res) => {
    if (!supabase) return res.status(503).json({ success: false, message: 'Database connection is not configured.' });
    try {
        const requestedOffset = Number(req.query.offset || 0);
        const offset = Number.isSafeInteger(requestedOffset) && requestedOffset >= 0 ? Math.min(requestedOffset, 100000) : 0;
        const conversations = await loadRecentChatSummaries(supabase, 100, offset);
        return res.status(200).json({ success: true, conversations, nextOffset: offset + conversations.length, hasMore: conversations.length === 100 });
    } catch (error) {
        console.error('Could not load chat inbox:', error.message);
        return res.status(500).json({ success: false, message: 'Chat inbox could not be loaded.' });
    }
});

app.get('/api/admin/chats/:id/messages', authenticateAdmin, async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid conversation ID.' });
    if (!supabase) return res.status(503).json({ success: false, message: 'Database connection is not configured.' });
    try {
        const { data: conversation, error: conversationError } = await supabase.from('chat_conversations')
            .select('id,conversation_type,driver_profile_id,visitor_name,visitor_email,status,created_at,last_message_at')
            .eq('id', req.params.id).maybeSingle();
        if (conversationError) throw conversationError;
        if (!conversation) return res.status(404).json({ success: false, message: 'Conversation not found.' });
        const { data: messages, error } = await supabase.from('chat_messages')
            .select('id,sender_role,body,created_at').eq('conversation_id', conversation.id)
            .order('created_at', { ascending: true }).limit(500);
        if (error) throw error;
        return res.status(200).json({ success: true, conversation, messages: messages || [] });
    } catch (error) {
        console.error('Could not load conversation:', error.message);
        return res.status(500).json({ success: false, message: 'Conversation could not be loaded.' });
    }
});

app.post('/api/admin/chats/:id/messages', authenticateAdmin, async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid conversation ID.' });
    const body = validateVisitorMessage(req.body?.body);
    if (!body) return res.status(400).json({ success: false, message: 'Write a message up to 2,000 characters.' });
    if (!supabase) return res.status(503).json({ success: false, message: 'Database connection is not configured.' });
    try {
        const { data: conversation, error: conversationError } = await supabase.from('chat_conversations')
            .select('id,status').eq('id', req.params.id).maybeSingle();
        if (conversationError) throw conversationError;
        if (!conversation) return res.status(404).json({ success: false, message: 'Conversation not found.' });
        if (conversation.status !== 'open') return res.status(409).json({ success: false, message: 'Reopen this conversation before replying.' });
        const { error: insertError } = await supabase.from('chat_messages').insert({ conversation_id: conversation.id, sender_role: 'admin', body });
        if (insertError) throw insertError;
        const { error: updateError } = await supabase.from('chat_conversations').update({ last_message_at: new Date().toISOString() }).eq('id', conversation.id);
        if (updateError) throw updateError;
        return res.status(201).json({ success: true });
    } catch (error) {
        console.error('Could not reply to chat conversation:', error.message);
        return res.status(500).json({ success: false, message: 'Your reply could not be sent.' });
    }
});

app.patch('/api/admin/chats/:id/status', authenticateAdmin, async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid conversation ID.' });
    const status = req.body?.status;
    if (!['open', 'closed'].includes(status)) return res.status(400).json({ success: false, message: 'Choose open or closed.' });
    if (!supabase) return res.status(503).json({ success: false, message: 'Database connection is not configured.' });
    try {
        const { error } = await supabase.from('chat_conversations').update({ status }).eq('id', req.params.id);
        if (error) throw error;
        return res.status(200).json({ success: true, status });
    } catch (error) {
        console.error('Could not update conversation status:', error.message);
        return res.status(500).json({ success: false, message: 'Conversation status could not be updated.' });
    }
});

// ─── Admin Dashboard ──────────────────────────────────────────────────────────
app.get('/api/admin/dashboard', authenticateAdmin, async (req, res) => {
    if (req.admin.role !== 'admin' || !ADMIN_EMAILS.includes((req.admin.email || '').toLowerCase())) {
        return res.status(403).json({ success: false, message: 'Forbidden.' });
    }
    try {
        if (!supabase) {
            return res.status(200).json({
                bookings: [], messages: [], drivers: [], chats: [], chatDataAvailable: false,
                stats: { total_bookings: 0, pending_bookings: 0, total_messages: 0, total_drivers: 0, total_chats: 0, page_views: 0, active_sessions: 1 },
                success: true, dbConnected: false,
            });
        }

        const [{ data: bookings, error: bError }, { data: messages, error: mError },
               { data: drivers, error: dError }, { data: analytics, error: aError }] = await Promise.all([
            supabase.from('bookings').select('*').order('created_at', { ascending: false }),
            supabase.from('messages').select('*').order('created_at', { ascending: false }),
            supabase.from('drivers').select('*').order('created_at', { ascending: false }),
            supabase.from('analytics').select('*'),
        ]);

        if (bError || mError || dError) throw (bError || mError || dError);
        if (aError) console.warn('Admin analytics are unavailable:', aError.message);

        // Chat data is an optional dashboard panel. A missing/unapplied chat
        // migration must not block admins from opening the core dashboard.
        let chats = [];
        let totalChats = 0;
        let chatDataAvailable = true;
        try {
            chats = await loadRecentChatSummaries(supabase, 5);
            const { count, error: chatCountError } = await supabase.from('chat_conversations').select('id', { count: 'exact', head: true });
            if (chatCountError) throw chatCountError;
            totalChats = count || 0;
        } catch (chatError) {
            chatDataAvailable = false;
            console.warn('Admin chat activity is unavailable:', chatError.message);
        }

        const stats = {
            total_bookings:   bookings?.length  || 0,
            pending_bookings: bookings?.filter(b => b.status === 'Pending').length || 0,
            total_messages:   messages?.length  || 0,
            total_drivers:    drivers?.length   || 0,
            total_chats:      totalChats || 0,
            page_views:       analytics?.find(a => a.metric === 'page_views')?.value || 0,
            active_sessions:  Math.floor(Math.random() * 5) + 1,
        };

        res.status(200).json({ bookings: bookings || [], messages: messages || [], drivers: drivers || [], chats, chatDataAvailable, stats, success: true, dbConnected: true });
    } catch (error) {
        console.error('Dashboard error:', error);
        // FIX #14: Never leak internal error messages to client
        res.status(500).json({ success: false, message: 'Failed to load dashboard.' });
    }
});

// ─── User Dashboard ───────────────────────────────────────────────────────────
app.get('/api/user/dashboard', authenticateUser, async (req, res) => {
    try {
        const userEmail = req.user.email;
        if (!userEmail) return res.status(400).json({ success: false, message: 'User email not found.' });
        if (!supabase)  return res.status(200).json({ bookings: [], success: true, dbConnected: false });

        const { data: bookings, error: bError } = await supabase
            .from('bookings').select('*').eq('email', userEmail).order('created_at', { ascending: false });

        if (bError) throw bError;
        res.status(200).json({ bookings: bookings || [], success: true, dbConnected: true });
    } catch (error) {
        console.error('User Dashboard error:', error);
        res.status(500).json({ success: false, message: 'Failed to load dashboard.' });
    }
});

// ─── Update Booking Status ────────────────────────────────────────────────────
app.post('/api/admin/bookings/:id/status', authenticateAdmin, async (req, res) => {
    if (req.admin.role !== 'admin') return res.status(403).json({ success: false, message: 'Forbidden.' });

    const VALID_STATUSES = ['Pending', 'Confirmed', 'Completed', 'Cancelled'];
    const status = req.body.status;
    if (!VALID_STATUSES.includes(status)) {
        return res.status(400).json({ success: false, message: 'Invalid status value.' });
    }

    try {
        if (!supabase) return res.status(200).json({ success: true });
        const { error } = await supabase.from('bookings').update({ status }).eq('id', req.params.id);
        if (error) throw error;
        res.status(200).json({ success: true });
    } catch (error) {
        console.error(error);
        res.status(500).json({ success: false, message: 'Failed to update status.' });
    }
});

// ─── Delete Booking ───────────────────────────────────────────────────────────
app.delete('/api/admin/bookings/:id', authenticateAdmin, async (req, res) => {
    if (req.admin.role !== 'admin') return res.status(403).json({ success: false, message: 'Forbidden.' });
    try {
        if (!supabase) return res.status(200).json({ success: true });
        const { error } = await supabase.from('bookings').delete().eq('id', req.params.id);
        if (error) throw error;
        res.status(200).json({ success: true });
    } catch (error) {
        console.error(error);
        res.status(500).json({ success: false, message: 'Failed to delete booking.' });
    }
});

app.delete('/api/admin/drivers/:id', authenticateAdmin, async (req, res) => {
    if (req.admin.role !== 'admin') return res.status(403).json({ success: false, message: 'Forbidden.' });
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) {
        return res.status(400).json({ success: false, message: 'Invalid driver ID.' });
    }
    if (!supabase) {
        return res.status(503).json({ success: false, message: 'Database connection is not configured.' });
    }
    try {
        const { data: driver, error: readError } = await supabase.from('drivers').select('application_data').eq('id', id).single();
        if (readError) throw readError;
        const paths = Object.values(driver?.application_data?.documents || {}).map((document) => document?.path).filter((path) => typeof path === 'string');
        if (paths.length) {
            const { error: storageError } = await supabase.storage.from(BUCKET).remove(paths);
            if (storageError) throw storageError;
        }
        const { error } = await supabase.from('drivers').delete().eq('id', id);
        if (error) throw error;
        return res.status(200).json({ success: true });
    } catch (error) {
        console.error('Failed to delete driver application:', error);
        return res.status(500).json({ success: false, message: 'Failed to delete driver application.' });
    }
});

app.get('/api/admin/drivers/:id/documents', authenticateAdmin, async (req, res) => {
    if (req.admin.role !== 'admin') return res.status(403).json({ success: false, message: 'Forbidden.' });
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ success: false, message: 'Invalid driver ID.' });
    if (!supabase) return res.status(503).json({ success: false, message: 'Database connection is not configured.' });
    try {
        const { data: driver, error: driverError } = await supabase.from('drivers').select('application_data').eq('id', id).single();
        if (driverError) throw driverError;
        const docs = driver?.application_data?.documents || {};
        const paths = Object.values(docs).map((document) => document?.path).filter((path) => typeof path === 'string');
        if (!paths.length) return res.status(200).json({ success: true, documents: {} });
        const { data: signed, error } = await supabase.storage.from(BUCKET).createSignedUrls(paths, PRIVATE_DOCUMENT_LINK_TTL_SECONDS);
        if (error) throw error;
        const signedByPath = new Map((signed || []).map((item) => [item.path, item.signedUrl]));
        const documents = Object.fromEntries(Object.entries(docs).map(([key, document]) => [key, { ...document, signedUrl: signedByPath.get(document.path) || null }]));
        return res.status(200).json({ success: true, documents, expiresIn: PRIVATE_DOCUMENT_LINK_TTL_SECONDS });
    } catch (error) {
        console.error('Could not sign driver documents:', error.message);
        return res.status(500).json({ success: false, message: 'Unable to load private documents.' });
    }
});

app.get('/api/admin/drivers/:id/documents/:documentKey/download', authenticateAdmin, async (req, res) => {
    if (req.admin.role !== 'admin') return res.status(403).json({ success: false, message: 'Forbidden.' });
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ success: false, message: 'Invalid driver ID.' });
    const { documentKey } = req.params;
    if (!Object.hasOwn(DOCUMENTS, documentKey)) return res.status(404).json({ success: false, message: 'The requested document is unavailable.' });
    if (!supabase) return res.status(503).json({ success: false, message: 'Database connection is not configured.' });

    try {
        const { data: driver, error: driverError } = await supabase.from('drivers').select('application_data').eq('id', id).single();
        if (driverError) throw driverError;
        const document = driver?.application_data?.documents?.[documentKey];
        const extension = getDocumentExtension(documentKey, document?.mimeType);
        const sessionId = typeof document?.path === 'string' ? document.path.match(/^applications\/([^/]+)\//)?.[1] : null;
        if (!extension || !validateSessionId(sessionId) || document.path !== `applications/${sessionId}/${documentKey}.${extension}`) {
            return res.status(404).json({ success: false, message: 'The requested document is unavailable.' });
        }

        const { data, error } = await supabase.storage.from(BUCKET).download(document.path);
        if (error || !data) {
            console.error('Could not download private driver document:', error?.message || 'Empty storage response.');
            return res.status(404).json({ success: false, message: 'The uploaded document could not be retrieved.' });
        }

        res.set({
            'Content-Type': document.mimeType,
            'Content-Disposition': `inline; filename="${documentKey}.${extension}"`,
            'Cache-Control': 'private, no-store',
            'X-Content-Type-Options': 'nosniff',
        });
        return res.status(200).send(Buffer.from(await data.arrayBuffer()));
    } catch (error) {
        console.error('Could not download private driver document:', error.message);
        return res.status(500).json({ success: false, message: 'Unable to download the private document.' });
    }
});

app.patch('/api/admin/drivers/:id/status', authenticateAdmin, async (req, res) => {
    if (req.admin.role !== 'admin') return res.status(403).json({ success: false, message: 'Forbidden.' });
    const id = Number(req.params.id);
    const status = req.body?.status;
    if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ success: false, message: 'Invalid driver ID.' });
    if (!APPLICATION_STATUSES.includes(status)) return res.status(400).json({ success: false, message: 'Invalid application status.' });
    if (!supabase) return res.status(503).json({ success: false, message: 'Database connection is not configured.' });
    const { error } = await supabase.from('drivers').update({ application_status: status, status_updated_at: new Date().toISOString() }).eq('id', id);
    if (error) {
        console.error('Could not update driver application status:', error.message);
        return res.status(500).json({ success: false, message: 'Could not update application status.' });
    }
    return res.status(200).json({ success: true, status });
});

app.patch('/api/admin/drivers/:id/availability', authenticateAdmin, async (req, res) => {
    if (req.admin.role !== 'admin') return res.status(403).json({ success: false, message: 'Forbidden.' });
    const id = Number(req.params.id);
    const available = req.body?.available;
    const target = req.body?.target || 'driver';
    if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ success: false, message: 'Invalid driver ID.' });
    if (typeof available !== 'boolean') return res.status(400).json({ success: false, message: 'Availability must be true or false.' });
    if (!['driver', 'vehicle'].includes(target)) return res.status(400).json({ success: false, message: 'Invalid availability target.' });
    if (!supabase) return res.status(503).json({ success: false, message: 'Database connection is not configured.' });
    try {
        const historyColumn = target === 'vehicle' ? 'vehicle_availability_history' : 'availability_history';
        const statusColumn = target === 'vehicle' ? 'vehicle_availability_status' : 'availability_status';
        const updatedColumn = target === 'vehicle' ? 'vehicle_availability_updated_at' : 'availability_updated_at';
        const { data: driver, error: readError } = await supabase.from('drivers').select(historyColumn).eq('id', id).single();
        if (readError) throw readError;
        const previousHistory = driver[historyColumn] || [];
        const timestamp = new Date().toISOString();
        const history = [...previousHistory, { available, changedAt: timestamp }].slice(-50);
        const { error } = await supabase.from('drivers').update({
            [statusColumn]: available ? 'available' : 'unavailable',
            [updatedColumn]: timestamp,
            [historyColumn]: history,
        }).eq('id', id);
        if (error) throw error;
        return res.status(200).json({ success: true, target, available, changedAt: timestamp });
    } catch (error) {
        console.error('Could not update driver availability:', error.message);
        return res.status(500).json({ success: false, message: 'Could not update driver availability.' });
    }
});

app.post('/api/admin/drivers/:id/request-documents', authenticateAdmin, async (req, res) => {
    if (req.admin.role !== 'admin') return res.status(403).json({ success: false, message: 'Forbidden.' });
    const id = Number(req.params.id);
    const message = typeof req.body?.message === 'string' ? req.body.message.trim().slice(0, 1200) : '';
    if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ success: false, message: 'Invalid driver ID.' });
    if (message.length < 4) return res.status(400).json({ success: false, message: 'Add a short note describing the missing information.' });
    if (!supabase) return res.status(503).json({ success: false, message: 'Database connection is not configured.' });
    try {
        const { data: driver, error: readError } = await supabase.from('drivers').select('name,email,application_data').eq('id', id).single();
        if (readError) throw readError;
        const applicationData = driver.application_data || {};
        const previousRequests = applicationData.management?.documentRequests || [];
        const requestedAt = new Date().toISOString();
        const { error: updateError } = await supabase.from('drivers').update({
            application_status: 'Documents Pending',
            status_updated_at: requestedAt,
            application_data: { ...applicationData, management: { ...applicationData.management, documentRequests: [...previousRequests, { message, requestedAt }].slice(-50) } },
        }).eq('id', id);
        if (updateError) throw updateError;
        await transporter.sendMail({
            from: `US Executive Travel <${process.env.EMAIL_USER || 'hello@us-executivetravel.com'}>`,
            to: driver.email,
            subject: 'More information needed for your driver application',
            text: `Hello ${driver.name},\n\nOur management team needs a little more information before we can continue reviewing your driver application:\n\n${message}\n\nPlease reply to this email or contact hello@us-executivetravel.com. Do not email medical reports or Enhanced DBS certificates.\n\nUS Executive Travels`,
        });
        return res.status(200).json({ success: true, status: 'Documents Pending' });
    } catch (error) {
        console.error('Could not request driver documents:', error.message);
        return res.status(500).json({ success: false, message: 'Could not send the document request.' });
    }
});

// ─── 404 catch-all ────────────────────────────────────────────────────────────
app.use((req, res) => {
    res.status(404).json({ success: false, message: 'Not found.' });
});

// ─── Global Error Handler ─────────────────────────────────────────────────────
// FIX #14: Never leak stack traces or internal messages
app.use((err, req, res, _next) => {
    console.error('Unhandled error:', err);
    res.status(500).json({ success: false, message: 'Internal server error.' });
});

// ─── Start ────────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
});
