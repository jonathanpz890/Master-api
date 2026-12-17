import {
  calculateUnitPrice,
  isMaterial,
  QUOTE_CURRENCY,
  VAT_RATE,
} from '../services/pricing.service';
import { Request, Response } from 'express';
import { sliceForQuote } from '../services/cloud-slicer';
import fs from 'fs';
import path from 'path';
import { createSliceJob } from '../services/slice-job.service';
import { logger } from '../../../lib/logger.js';

export const sliceModelController = async (req: Request, res: Response): Promise<void> => {
  const file = req.file;

  if (!file) {
    res.status(400).json({ error: 'No STL file uploaded' });
    return;
  }

  const { material = 'PLA', infill = '20', layerHeight = '0.20' } = req.body;

  // Parse parameters
  const parsedInfill = Number(infill);
  const parsedLayerHeight = Number(layerHeight);

  // Validate inputs
  if (!Number.isInteger(parsedInfill) || parsedInfill < 10 || parsedInfill > 100) {
    // Delete file before returning error
    if (fs.existsSync(file.path)) fs.unlinkSync(file.path);
    res.status(400).json({ error: 'Infill must be a number between 10 and 100' });
    return;
  }

  const validLayerHeights = [0.12, 0.2, 0.28];
  if (isNaN(parsedLayerHeight) || !validLayerHeights.includes(parsedLayerHeight)) {
    // Delete file before returning error
    if (fs.existsSync(file.path)) fs.unlinkSync(file.path);
    res.status(400).json({ error: 'Layer height must be one of: 0.12, 0.20, 0.28' });
    return;
  }

  const normalizedMaterial = typeof material === 'string' ? material.toUpperCase() : '';
  if (!isMaterial(normalizedMaterial)) {
    // Delete file before returning error
    if (fs.existsSync(file.path)) fs.unlinkSync(file.path);
    res.status(400).json({ error: 'Material must be one of: PLA, PETG, TPU' });
    return;
  }

  const cancellation = new AbortController();
  const cancel = () => cancellation.abort();
  res.once('close', cancel);
  try {
    logger.info('Slicing requested', {
      filename: file.filename,
      size: file.size,
      material,
      infill: parsedInfill,
      layerHeight: parsedLayerHeight,
    });

    const result = await sliceForQuote(
      file.path,
      normalizedMaterial,
      parsedInfill,
      parsedLayerHeight,
      cancellation.signal,
    );
    const pricing = calculateUnitPrice(normalizedMaterial, result.weightg, result.timeSeconds);
    const securedResult = await createSliceJob(result, pricing.total);
    try {
      fs.renameSync(file.path, path.join(path.dirname(file.path), securedResult.fileKey!));
    } catch (renameError) {
      logger.error('Failed to retain completed sliced upload', renameError);
      res.status(500).json({ error: 'Failed to retain sliced model' });
      return;
    }

    res.status(200).json({
      success: true,
      data: {
        ...securedResult,
        pricing: {
          ...pricing,
          currency: QUOTE_CURRENCY,
          vatRate: VAT_RATE,
        },
      },
    });
  } catch (error: any) {
    logger.error('Slicing request failed', error);

    // Ensure file gets deleted if service threw error before cleanup
    if (fs.existsSync(file.path)) {
      try {
        fs.unlinkSync(file.path);
      } catch (err) {
        // ignore
      }
    }

    if (res.destroyed) return;
    if (error.message === 'SLICER_TIMEOUT') {
      res.status(504).json({ error: 'Slicing timed out', message: 'Try a simpler model.' });
      return;
    }

    if (error.message === 'MODEL_TOO_LARGE') {
      res.status(400).json({
        error: 'Model Too Large',
        message:
          'The model is too large to fit on the Bambu Lab P1S build volume (256mm x 256mm x 256mm). Please scale it down or split it.',
      });
      return;
    }

    if (error.message === 'INVALID_STL_FILE') {
      res.status(400).json({
        error: 'Invalid STL File',
        message: 'The STL file appears to be empty or corrupted and could not be parsed.',
      });
      return;
    }

    if (error.message === 'SLICER_BUSY') {
      res
        .status(429)
        .json({ error: 'Slicer is busy', message: 'Please try again in a few minutes.' });
      return;
    }

    if (error.message === 'SLICER_UNAVAILABLE') {
      res
        .status(503)
        .json({ error: 'Slicing engine unavailable', message: 'Please try again later.' });
      return;
    }

    res.status(500).json({
      error: 'Slicing engine failure',
      message: 'Slicing execution failed',
    });
  } finally {
    res.off('close', cancel);
  }
};
