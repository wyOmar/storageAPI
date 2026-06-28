const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const { S3Client, GetObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');

const app = express();

// 1. CORS Lockdown (Only your CloudFront site can talk to this API)
app.use(cors({
    origin: process.env.FRONTEND_URL
}));
app.use(express.json());

// 2. The Bouncer (Requires your master password)
app.use((req, res, next) => {
    const providedKey = req.headers['x-api-key'];
    if (providedKey !== process.env.SECRET_API_KEY) {
        return res.status(401).json({ error: "Access Denied. Nice try!" });
    }
    next();
});

// 3. Connect to MongoDB
mongoose.connect(process.env.MONGO_URI)
    .then(() => console.log('Connected to MongoDB'))
    .catch(err => console.error('MongoDB error:', err));

// Explicitly target the 'vincentnotes' collection
const NoteSchema = new mongoose.Schema({
    title: String,
    content: String,
    imageKey: String,
});
const Note = mongoose.model('Note', NoteSchema, 'vincentnotes');

// 4. Configure MinIO connection
const s3Client = new S3Client({
    region: 'us-east-1',
    endpoint: process.env.MINIO_ENDPOINT,
    credentials: {
        accessKeyId: process.env.MINIO_ACCESS_KEY,
        secretAccessKey: process.env.MINIO_SECRET_KEY
    },
    forcePathStyle: true
});

// 5. Fetch Notes Route
app.get('/api/notes', async (req, res) => {
    try {
        const notes = await Note.find();
        
        const notesWithImages = await Promise.all(notes.map(async (note) => {
            let secureImageUrl = null;
            if (note.imageKey) {
                const command = new GetObjectCommand({
                    Bucket: process.env.BUCKET_NAME,
                    Key: note.imageKey
                });
                secureImageUrl = await getSignedUrl(s3Client, command, { expiresIn: 900 });
            }
            return {
                _id: note._id,
                title: note.title,
                content: note.content,
                imageUrl: secureImageUrl
            };
        }));
        res.json(notesWithImages);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Server running on port ${PORT}`));