const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const multer = require('multer');
const sharp = require('sharp');
const sizeOf = require('image-size');
const { S3Client, GetObjectCommand, PutObjectCommand, DeleteObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const vision = require('@google-cloud/vision');

const app = express();
const upload = multer({ storage: multer.memoryStorage() });
const visionClient = new vision.ImageAnnotatorClient();

app.use(cors({ origin: process.env.FRONTEND_URL }));
app.use(express.json());

app.use((req, res, next) => {
    if (req.headers['x-api-key'] !== process.env.SECRET_API_KEY) {
        return res.status(401).json({ error: "ACCESS_DENIED." });
    }
    next();
});

mongoose.connect(process.env.MONGO_URI)
    .then(() => console.log('DB_CONNECTED'))
    .catch(err => console.error('DB_ERROR:', err));

const ImageSchema = new mongoose.Schema({
    key: String,
    thumbKey: String,
    uploadDate: { type: Date, default: Date.now },
    sizeBytes: Number,
    width: Number,
    height: Number,
    isDeleted: { type: Boolean, default: false },
    deletedAt: Date,
    visionData: {
        labels: [String],
        text: String,
        webGuesses: [String],
        webEntities: [String],
        objects: [String]
    }
});

const NoteSchema = new mongoose.Schema({
    title: { type: String, default: '' },
    content: { type: String, default: '' },
    images: [ImageSchema],
    createdAt: { type: Date, default: Date.now },
    updatedAt: { type: Date, default: Date.now },
    isDeleted: { type: Boolean, default: false },
    deletedAt: Date
});

const Note = mongoose.model('Note', NoteSchema, 'vincentnotes');

const s3Client = new S3Client({
    region: 'us-east-1',
    endpoint: process.env.MINIO_ENDPOINT,
    credentials: {
        accessKeyId: process.env.MINIO_ACCESS_KEY,
        secretAccessKey: process.env.MINIO_SECRET_KEY
    },
    forcePathStyle: true
});

setInterval(async () => {
    const cutoff = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);
    try {
        const expiredNotes = await Note.find({ isDeleted: true, deletedAt: { $lte: cutoff } });
        for (let note of expiredNotes) {
            for (let img of note.images) {
                await s3Client.send(new DeleteObjectCommand({ Bucket: process.env.BUCKET_NAME, Key: img.key }));
                if (img.thumbKey) await s3Client.send(new DeleteObjectCommand({ Bucket: process.env.BUCKET_NAME, Key: img.thumbKey }));
            }
            await Note.findByIdAndDelete(note._id);
        }
        
        const activeNotes = await Note.find({ "images.isDeleted": true, "images.deletedAt": { $lte: cutoff } });
        for (let note of activeNotes) {
            const imagesToDelete = note.images.filter(i => i.isDeleted && i.deletedAt <= cutoff);
            for (let img of imagesToDelete) {
                await s3Client.send(new DeleteObjectCommand({ Bucket: process.env.BUCKET_NAME, Key: img.key }));
                if (img.thumbKey) await s3Client.send(new DeleteObjectCommand({ Bucket: process.env.BUCKET_NAME, Key: img.thumbKey }));
            }
            note.images = note.images.filter(i => !(i.isDeleted && i.deletedAt <= cutoff));
            await note.save();
        }
    } catch (err) {
        console.error("SWEEPER_FAULT:", err);
    }
}, 12 * 60 * 60 * 1000);

// ==========================================
// API ROUTES
// ==========================================

app.get('/api/notes', async (req, res) => {
    try {
        const isTrash = req.query.trash === 'true';
        const notes = await Note.find({ isDeleted: isTrash }).sort({ updatedAt: -1 });
        
        const processedNotes = await Promise.all(notes.map(async (note) => {
            const processedImages = await Promise.all(note.images.map(async (img) => {
                let url = null, thumbUrl = null;
                if (!img.isDeleted) {
                    url = await getSignedUrl(s3Client, new GetObjectCommand({ Bucket: process.env.BUCKET_NAME, Key: img.key }), { expiresIn: 900 });
                    if (img.thumbKey) {
                        thumbUrl = await getSignedUrl(s3Client, new GetObjectCommand({ Bucket: process.env.BUCKET_NAME, Key: img.thumbKey }), { expiresIn: 900 });
                    }
                }
                return { ...img.toObject(), url, thumbUrl };
            }));
            return { ...note.toObject(), images: processedImages.filter(i => i.isDeleted === isTrash) };
        }));
        res.json(processedNotes);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.post('/api/notes', async (req, res) => {
    try {
        const newNote = new Note({ title: "UNTITLED", content: "" });
        await newNote.save();
        res.status(201).json(newNote);
    } catch (err) {
        res.status(500).json({ error: 'CREATION_FAULT' });
    }
});

app.put('/api/notes/:id', async (req, res) => {
    try {
        const { title, content, isDeleted, restore } = req.body;
        const update = { updatedAt: Date.now() };
        if (title !== undefined) update.title = title;
        if (content !== undefined) update.content = content;
        
        if (isDeleted) {
            update.isDeleted = true;
            update.deletedAt = Date.now();
        }
        if (restore) {
            update.isDeleted = false;
            update.deletedAt = null;
        }

        const updatedNote = await Note.findByIdAndUpdate(req.params.id, update, { new: true });
        res.json(updatedNote);
    } catch (err) {
        res.status(500).json({ error: 'UPDATE_FAULT' });
    }
});

// POST Upload Image (Instant MinIO + Detached Vision)
app.post('/api/notes/:id/images', upload.single('image'), async (req, res) => {
    try {
        let note;
        if (req.params.id === 'global') {
            note = await Note.findOne({ title: '__GLOBAL_MEDIA__' });
            if (!note) {
                note = new Note({ title: '__GLOBAL_MEDIA__', content: 'SYSTEM_FOLDER' });
                await note.save();
            }
        } else {
            note = await Note.findById(req.params.id);
            if (!note) return res.status(404).json({ error: 'NOTE_NOT_FOUND' });
        }

        const baseFilename = `${Date.now()}-${req.file.originalname.replace(/\s+/g, '-')}`;
        const imageKey = `raw-${baseFilename}`;
        const thumbKey = `thumb-${baseFilename}`;

        const thumbBuffer = await sharp(req.file.buffer)
            .resize({ width: 400 })
            .jpeg({ quality: 80 })
            .toBuffer();

        await Promise.all([
            s3Client.send(new PutObjectCommand({ Bucket: process.env.BUCKET_NAME, Key: imageKey, Body: req.file.buffer, ContentType: req.file.mimetype })),
            s3Client.send(new PutObjectCommand({ Bucket: process.env.BUCKET_NAME, Key: thumbKey, Body: thumbBuffer, ContentType: 'image/jpeg' }))
        ]);

        let dimensions = { width: 0, height: 0 };
        try { dimensions = sizeOf(req.file.buffer); } catch(e) {}

        const newImageData = {
            key: imageKey,
            thumbKey: thumbKey,
            sizeBytes: req.file.size,
            width: dimensions.width,
            height: dimensions.height
        };

        note.images.push(newImageData);
        note.updatedAt = Date.now();
        await note.save();

        const savedImage = note.images[note.images.length - 1];

        const [url, thumbUrl] = await Promise.all([
            getSignedUrl(s3Client, new GetObjectCommand({ Bucket: process.env.BUCKET_NAME, Key: imageKey }), { expiresIn: 900 }),
            getSignedUrl(s3Client, new GetObjectCommand({ Bucket: process.env.BUCKET_NAME, Key: thumbKey }), { expiresIn: 900 })
        ]);

        // INSTANT RESPONSE TO FRONTEND
        res.status(201).json({ ...savedImage.toObject(), url, thumbUrl });

        // DETACHED ASYNC VISION API
        (async () => {
            try {
                const [visionResult] = await visionClient.annotateImage({
                    image: { content: req.file.buffer },
                    features: [
                        { type: 'LABEL_DETECTION' },
                        { type: 'TEXT_DETECTION' },
                        { type: 'WEB_DETECTION' },
                        { type: 'OBJECT_LOCALIZATION' }
                    ]
                });

                const visionData = {
                    labels: visionResult.labelAnnotations?.filter(l => l.score >= 0.7).map(l => `${l.description} (${l.score.toFixed(2)})`) || [],
                    text: visionResult.fullTextAnnotation?.text || '',
                    webGuesses: visionResult.webDetection?.bestGuessLabels?.map(g => g.label) || [],
                    webEntities: visionResult.webDetection?.webEntities?.filter(w => w.score >= 0.7 && w.description).map(w => `${w.description} (${w.score.toFixed(2)})`) || [],
                    objects: visionResult.localizedObjectAnnotations?.filter(o => o.score >= 0.7).map(o => `${o.name} (${o.score.toFixed(2)})`) || []
                };

                const targetNote = await Note.findById(note._id);
                if (targetNote) {
                    const targetImage = targetNote.images.id(savedImage._id);
                    if (targetImage) {
                        targetImage.visionData = visionData;
                        await targetNote.save();
                    }
                }
            } catch (err) {
                console.error("BACKGROUND_VISION_FAULT:", err);
            }
        })();

    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'UPLOAD_FAULT' });
    }
});

app.delete('/api/notes/:id', async (req, res) => {
    try {
        const { imageId, force } = req.query;
        const note = await Note.findById(req.params.id);
        
        if (imageId) {
            const img = note.images.id(imageId);
            if (force === 'true') {
                await Promise.all([
                    s3Client.send(new DeleteObjectCommand({ Bucket: process.env.BUCKET_NAME, Key: img.key })),
                    img.thumbKey ? s3Client.send(new DeleteObjectCommand({ Bucket: process.env.BUCKET_NAME, Key: img.thumbKey })) : null
                ]);
                note.images.pull(imageId);
            } else {
                img.isDeleted = true;
                img.deletedAt = Date.now();
            }
        } else {
            if (force === 'true') {
                for (let img of note.images) {
                    await s3Client.send(new DeleteObjectCommand({ Bucket: process.env.BUCKET_NAME, Key: img.key }));
                    if (img.thumbKey) await s3Client.send(new DeleteObjectCommand({ Bucket: process.env.BUCKET_NAME, Key: img.thumbKey }));
                }
                await Note.findByIdAndDelete(req.params.id);
                return res.json({ message: 'HARD_DELETED' });
            } else {
                note.isDeleted = true;
                note.deletedAt = Date.now();
            }
        }
        await note.save();
        res.json({ message: 'OPERATION_COMPLETE' });
    } catch (err) {
        res.status(500).json({ error: 'DELETE_FAULT' });
    }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`SYSTEM_ONLINE: ${PORT}`));