const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const multer = require('multer');
const sizeOf = require('image-size');
const { S3Client, GetObjectCommand, PutObjectCommand, DeleteObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');

const app = express();
const upload = multer({ storage: multer.memoryStorage() });

app.use(cors({ origin: process.env.FRONTEND_URL }));
app.use(express.json());

// API Key Bouncer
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
    uploadDate: { type: Date, default: Date.now },
    sizeBytes: Number,
    width: Number,
    height: Number,
    isDeleted: { type: Boolean, default: false },
    deletedAt: Date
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

// CRON: 14-Day Hard Delete Sweeper (Runs every 12 hours)
setInterval(async () => {
    const cutoff = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);
    try {
        // 1. Delete expired notes and their images
        const expiredNotes = await Note.find({ isDeleted: true, deletedAt: { $lte: cutoff } });
        for (let note of expiredNotes) {
            for (let img of note.images) {
                await s3Client.send(new DeleteObjectCommand({ Bucket: process.env.BUCKET_NAME, Key: img.key }));
            }
            await Note.findByIdAndDelete(note._id);
        }
        
        // 2. Delete expired images from active notes
        const activeNotes = await Note.find({ "images.isDeleted": true, "images.deletedAt": { $lte: cutoff } });
        for (let note of activeNotes) {
            const imagesToDelete = note.images.filter(i => i.isDeleted && i.deletedAt <= cutoff);
            for (let img of imagesToDelete) {
                await s3Client.send(new DeleteObjectCommand({ Bucket: process.env.BUCKET_NAME, Key: img.key }));
            }
            note.images = note.images.filter(i => !(i.isDeleted && i.deletedAt <= cutoff));
            await note.save();
        }
    } catch (err) {
        console.error("SWEEPER_FAULT:", err);
    }
}, 12 * 60 * 60 * 1000);

// GET All Notes (Active or Trash depending on query)
app.get('/api/notes', async (req, res) => {
    try {
        const isTrash = req.query.trash === 'true';
        const notes = await Note.find({ isDeleted: isTrash }).sort({ updatedAt: -1 });
        
        const processedNotes = await Promise.all(notes.map(async (note) => {
            const processedImages = await Promise.all(note.images.map(async (img) => {
                let url = null;
                if (!img.isDeleted) {
                    const cmd = new GetObjectCommand({ Bucket: process.env.BUCKET_NAME, Key: img.key });
                    url = await getSignedUrl(s3Client, cmd, { expiresIn: 900 });
                }
                return { ...img.toObject(), url };
            }));
            return { ...note.toObject(), images: processedImages.filter(i => i.isDeleted === isTrash) };
        }));
        res.json(processedNotes);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// POST New Empty Note
app.post('/api/notes', async (req, res) => {
    try {
        const newNote = new Note({ title: "UNTITLED", content: "" });
        await newNote.save();
        res.status(201).json(newNote);
    } catch (err) {
        res.status(500).json({ error: 'CREATION_FAULT' });
    }
});

// PUT Auto-Save Note text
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

// POST Upload Image to Note
app.post('/api/notes/:id/images', upload.single('image'), async (req, res) => {
    try {
        const note = await Note.findById(req.params.id);
        if (!note) return res.status(404).json({ error: 'NOTE_NOT_FOUND' });

        const imageKey = `${Date.now()}-${req.file.originalname.replace(/\s+/g, '-')}`;
        await s3Client.send(new PutObjectCommand({
            Bucket: process.env.BUCKET_NAME,
            Key: imageKey,
            Body: req.file.buffer,
            ContentType: req.file.mimetype,
        }));

        let dimensions = { width: 0, height: 0 };
        try { dimensions = sizeOf(req.file.buffer); } catch(e) {}

        const newImageData = {
            key: imageKey,
            sizeBytes: req.file.size,
            width: dimensions.width,
            height: dimensions.height
        };

        // Save first to generate the MongoDB _id
        note.images.push(newImageData);
        note.updatedAt = Date.now();
        await note.save();

        // Grab the exact image object that was just saved (with its new _id)
        const savedImage = note.images[note.images.length - 1];

        // Get URL immediately to render without reload
        const url = await getSignedUrl(s3Client, new GetObjectCommand({ Bucket: process.env.BUCKET_NAME, Key: imageKey }), { expiresIn: 900 });
        
        res.status(201).json({ ...savedImage.toObject(), url });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'UPLOAD_FAULT' });
    }
});

// DELETE Note or Image (Soft / Hard)
app.delete('/api/notes/:id', async (req, res) => {
    try {
        const { imageId, force } = req.query;
        const note = await Note.findById(req.params.id);
        
        if (imageId) {
            const img = note.images.id(imageId);
            if (force === 'true') {
                await s3Client.send(new DeleteObjectCommand({ Bucket: process.env.BUCKET_NAME, Key: img.key }));
                note.images.pull(imageId);
            } else {
                img.isDeleted = true;
                img.deletedAt = Date.now();
            }
        } else {
            if (force === 'true') {
                for (let img of note.images) {
                    await s3Client.send(new DeleteObjectCommand({ Bucket: process.env.BUCKET_NAME, Key: img.key }));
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