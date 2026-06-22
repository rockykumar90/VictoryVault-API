import express from 'express';
import cors from 'cors';
import multer from 'multer';
import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs';
import dotenv from 'dotenv';
import { Client } from '@gradio/client';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 5000;

// Enable CORS for frontend dev server and production
const allowedOrigins = [
  process.env.FRONTEND_URL,
  'http://localhost:5173',
  'http://localhost:5174',
  'http://127.0.0.1:5173',
  'http://127.0.0.1:5174'
].filter(Boolean);

app.use(cors({
  origin: (origin, callback) => {
    if (!origin) return callback(null, true);
    if (
      allowedOrigins.indexOf(origin) !== -1 ||
      origin.startsWith('http://localhost:') ||
      origin.startsWith('http://127.0.0.1:')
    ) {
      return callback(null, true);
    }
    callback(new Error('Not allowed by CORS'));
  },
  credentials: true
}));

app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

// Create uploads directory if not exists
const uploadDir = path.join(__dirname, '..', 'uploads');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

// Serve uploaded files statically
app.use('/uploads', express.static(uploadDir));

// Multer configuration for file uploads
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, uploadDir);
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1e9);
    cb(null, `${file.fieldname}-${uniqueSuffix}${path.extname(file.originalname)}`);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 } // 10MB limit
});

// Status check API
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', message: 'Victory Vault API is running smoothly' });
});

// File upload API
app.post('/api/upload', upload.single('file'), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'No file uploaded' });
  }
  
  // Return the URL for accessing the file
  const fileUrl = `${req.protocol}://${req.get('host')}/uploads/${req.file.filename}`;
  res.json({
    message: 'File uploaded successfully',
    filename: req.file.filename,
    url: fileUrl
  });
});

// AI Background removal API (Multi-tier Pipeline)
app.post('/api/remove-bg', upload.single('file'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'No file uploaded' });
  }

  const filePath = req.file.path;
  try {
    const fileBuffer = fs.readFileSync(filePath);

    // Retrieve client-supplied keys from headers, fallback to env variables
    const removeBgKey = req.headers['x-remove-bg-api-key'] || process.env.REMOVE_BG_API_KEY;
    const hfToken = req.headers['x-hf-token'] || process.env.HF_TOKEN;

    // Tier 1: Try remove.bg if API key is provided
    if (removeBgKey) {
      try {
        console.log("[AI BG Remove] Attempting remove.bg with API Key...");
        const formData = new FormData();
        const fileBlob = new Blob([fileBuffer], { type: req.file.mimetype });
        formData.append('image_file', fileBlob, req.file.filename);
        formData.append('size', 'auto');

        const response = await fetch('https://api.remove.bg/v1.0/removebg', {
          method: 'POST',
          headers: {
            'X-Api-Key': removeBgKey
          },
          body: formData
        });

        if (response.status === 200) {
          const outputBuffer = Buffer.from(await response.arrayBuffer());
          const filename = `nobg-removebg-${Date.now()}.png`;
          const outputPath = path.join(uploadDir, filename);
          fs.writeFileSync(outputPath, outputBuffer);

          // Cleanup original
          if (fs.existsSync(filePath)) {
            fs.unlinkSync(filePath);
          }

          const fileUrl = `${req.protocol}://${req.get('host')}/uploads/${filename}`;
          console.log("[AI BG Remove] Successfully removed background via remove.bg!");
          return res.json({
            message: 'Background removed via remove.bg',
            url: fileUrl
          });
        } else {
          const errMsg = await response.text();
          console.warn(`[AI BG Remove] remove.bg returned status ${response.status}:`, errMsg);
        }
      } catch (removeBgErr) {
        console.error("[AI BG Remove] remove.bg API attempt failed:", removeBgErr);
      }
    }

    // Tier 2: Try briaai/BRIA-RMBG-2.0 (Fast and highly accurate BRIA RMBG-2.0 model)
    try {
      console.log("[AI BG Remove] Attempting briaai/BRIA-RMBG-2.0...");
      const fileBlob = new Blob([fileBuffer], { type: req.file.mimetype });
      const client = await Client.connect("briaai/BRIA-RMBG-2.0");
      const result = await client.predict("/image", {
        image: fileBlob
      });

      if (result && result.data && result.data[1] && result.data[1].url) {
        const imageUrl = result.data[1].url;
        console.log("[AI BG Remove] BRIA-RMBG-2.0 prediction success! Fetching transparent image...");
        const response = await fetch(imageUrl);
        const outputBuffer = Buffer.from(await response.arrayBuffer());

        const filename = `nobg-bria2-${Date.now()}.png`;
        const outputPath = path.join(uploadDir, filename);
        fs.writeFileSync(outputPath, outputBuffer);

        if (fs.existsSync(filePath)) {
          fs.unlinkSync(filePath);
        }

        const fileUrl = `${req.protocol}://${req.get('host')}/uploads/${filename}`;
        console.log("[AI BG Remove] Successfully removed background via BRIA-RMBG-2.0!");
        return res.json({
          message: 'Background removed via BRIA-RMBG-2.0',
          url: fileUrl
        });
      } else {
        console.warn("[AI BG Remove] BRIA-RMBG-2.0 returned invalid prediction data structure");
      }
    } catch (bria2Err) {
      console.error("[AI BG Remove] BRIA-RMBG-2.0 attempt failed:", bria2Err);
    }

    // Tier 3: Try ZhengPeng7/BiRefNet_demo (BiRefNet space) - Free state-of-the-art high-accuracy option
    try {
      console.log("[AI BG Remove] Attempting ZhengPeng7/BiRefNet_demo (BiRefNet)...");
      const fileBlob = new Blob([fileBuffer], { type: req.file.mimetype });
      const client = await Client.connect("ZhengPeng7/BiRefNet_demo");
      const result = await client.predict("/image", {
        images: fileBlob,
        resolution: "1024x1024",
        weights_file: "Portrait" // Optimizes edges specifically for portrait/passport photography!
      });

      if (result && result.data && result.data[0] && result.data[0][1]) {
        const outputImage = result.data[0][1];
        const imageUrl = outputImage.url;
        
        console.log("[AI BG Remove] BiRefNet prediction success! Fetching transparent image...");
        const response = await fetch(imageUrl);
        const outputBuffer = Buffer.from(await response.arrayBuffer());

        const filename = `nobg-birefnet-${Date.now()}.png`;
        const outputPath = path.join(uploadDir, filename);
        fs.writeFileSync(outputPath, outputBuffer);

        if (fs.existsSync(filePath)) {
          fs.unlinkSync(filePath);
        }

        const fileUrl = `${req.protocol}://${req.get('host')}/uploads/${filename}`;
        console.log("[AI BG Remove] Successfully removed background via BiRefNet!");
        return res.json({
          message: 'Background removed via BiRefNet',
          url: fileUrl
        });
      } else {
        console.warn("[AI BG Remove] BiRefNet returned invalid prediction data structure");
      }
    } catch (birefnetErr) {
      console.error("[AI BG Remove] BiRefNet attempt failed:", birefnetErr);
    }

    // Tier 3: Try api4ai demo endpoint as default zero-config free solution
    try {
      console.log("[AI BG Remove] Attempting api4ai demo endpoint...");
      const api4aiFormData = new FormData();
      const api4aiBlob = new Blob([fileBuffer], { type: req.file.mimetype });
      api4aiFormData.append('image', api4aiBlob, req.file.filename);

      const api4aiRes = await fetch("https://demo.api4ai.cloud/img-bg-removal/v1/results", {
        method: 'POST',
        body: api4aiFormData
      });

      if (api4aiRes.status === 200) {
        const api4aiJson = await api4aiRes.json();
        const resultObj = api4aiJson.results?.[0];
        const statusCode = resultObj?.status?.code?.toLowerCase();
        if (resultObj && (statusCode === 'ok' || statusCode === 'success') && resultObj.entities?.[0]?.image) {
          const base64Data = resultObj.entities[0].image;
          const outputBuffer = Buffer.from(base64Data, 'base64');
          const filename = `nobg-api4ai-${Date.now()}.png`;
          const outputPath = path.join(uploadDir, filename);
          fs.writeFileSync(outputPath, outputBuffer);

          if (fs.existsSync(filePath)) {
            fs.unlinkSync(filePath);
          }

          const fileUrl = `${req.protocol}://${req.get('host')}/uploads/${filename}`;
          console.log("[AI BG Remove] Successfully removed background via api4ai!");
          return res.json({
            message: 'Background removed via api4ai',
            url: fileUrl
          });
        } else {
          console.warn("[AI BG Remove] api4ai failed or returned invalid response:", resultObj?.status?.message);
        }
      } else {
        console.warn(`[AI BG Remove] api4ai returned status ${api4aiRes.status}`);
      }
    } catch (api4aiErr) {
      console.error("[AI BG Remove] api4ai attempt failed:", api4aiErr);
    }

    // Tier 4: Try Hugging Face Gradio client if HF Token is provided/client-supplied
    if (hfToken) {
      try {
        console.log("[AI BG Remove] Attempting HF Gradio space briaai/RMBG-1.4 with Token...");
        const fileBlob = new Blob([fileBuffer], { type: req.file.mimetype });
        const client = await Client.connect("briaai/RMBG-1.4", { hf_token: hfToken });
        const result = await client.predict("/predict", {
          image: fileBlob
        });

        if (result && result.data && result.data[0]) {
          const outputImage = result.data[0];
          const imageUrl = outputImage.url;
          
          const response = await fetch(imageUrl);
          const outputBuffer = Buffer.from(await response.arrayBuffer());

          const filename = `nobg-hf-${Date.now()}.png`;
          const outputPath = path.join(uploadDir, filename);
          fs.writeFileSync(outputPath, outputBuffer);

          if (fs.existsSync(filePath)) {
            fs.unlinkSync(filePath);
          }

          const fileUrl = `${req.protocol}://${req.get('host')}/uploads/${filename}`;
          console.log("[AI BG Remove] Successfully removed background via HF Gradio!");
          return res.json({
            message: 'Background removed via HF Gradio',
            url: fileUrl
          });
        }
      } catch (hfErr) {
        console.error("[AI BG Remove] HF Gradio attempt failed:", hfErr);
      }
    }

    throw new Error('All background removal API backends failed or were skipped.');
  } catch (err) {
    console.error('[AI BG Remove Error]', err);
    // Cleanup original on error
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
    return res.status(500).json({ error: 'AI background removal failed: ' + err.message });
  }
});


// Safety error handlers to prevent server crashes on remote network timeout/aborted errors
process.on('unhandledRejection', (reason, promise) => {
  console.error('[Unhandled Rejection] at:', promise, 'reason:', reason);
});

process.on('uncaughtException', (err) => {
  console.error('[Uncaught Exception] thrown:', err);
});

// Start the server
app.listen(PORT, () => {
  console.log(`[Server] Victory Vault backend is running on port ${PORT}`);
});
