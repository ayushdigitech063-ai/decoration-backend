const express = require('express');
const mongoose = require('mongoose');
const { protect, adminOrSuperAdmin } = require('../middleware/authMiddleware');
const Package = require('../models/Package');
const City = require('../models/City');

const router = express.Router();

const FALLBACK_CITIES = [
  'Delhi', 'Mumbai', 'Bangalore', 'Hyderabad', 'Chennai',
  'Ahmedabad', 'Jaipur', 'Pune', 'Kolkata', 'Lucknow',
  'Gurugram', 'Noida', 'Ghaziabad', 'Faridabad'
];

function slugify(text) {
  if (!text) return '';
  return text.toString().toLowerCase().trim()
    .replace(/\s+/g, '-')
    .replace(/[^\w\-]+/g, '')
    .replace(/\-\-+/g, '-')
    .replace(/^-+/, '')
    .replace(/-+$/, '');
}

async function getActiveCityList() {
  const activeCities = await City.find({ isActive: true }).sort({ order: 1, name: 1 });
  if (activeCities.length > 0) {
    return activeCities.map((c) => c.name.trim()).filter(Boolean);
  }
  return FALLBACK_CITIES;
}

// GET /api/packages/resolve-city - Resolve package availability in targetCity
router.get('/resolve-city', async (req, res) => {
  try {
    const { packageGroupId, slug, targetCity } = req.query;
    if (!targetCity) {
      return res.status(400).json({ message: 'targetCity parameter is required' });
    }

    const cityRegex = new RegExp(`^${String(targetCity).trim()}$`, 'i');
    let matchedPackage = null;

    if (packageGroupId) {
      matchedPackage = await Package.findOne({
        packageGroupId: String(packageGroupId).trim(),
        city: cityRegex
      });
    }

    if (!matchedPackage && slug) {
      const cleanSlug = slugify(slug);
      matchedPackage = await Package.findOne({
        slug: cleanSlug,
        city: cityRegex
      });
    }

    // Fallback to legacy "All" / "All Cities" packages if no city-specific entry exists
    if (!matchedPackage && (packageGroupId || slug)) {
      const legacyQuery = {
        city: { $in: ['All', 'All Cities', '', null] }
      };
      if (packageGroupId) legacyQuery.packageGroupId = String(packageGroupId).trim();
      else if (slug) legacyQuery.slug = slugify(slug);

      matchedPackage = await Package.findOne(legacyQuery);
    }

    if (!matchedPackage) {
      return res.status(404).json({
        found: false,
        message: `Package is not currently available in ${targetCity}`
      });
    }

    res.json({ found: true, package: matchedPackage });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// GET all packages or filter by pageTarget & city
router.get('/', async (req, res) => {
  try {
    const query = {};
    if (req.query.pageTarget && req.query.pageTarget !== 'all') {
      query.pageTarget = req.query.pageTarget;
    }
    if (req.query.city && req.query.city.toLowerCase() !== 'all' && req.query.city.toLowerCase() !== 'all cities') {
      const cityRegex = new RegExp(`^${String(req.query.city).trim()}$`, 'i');
      query.$or = [
        { city: cityRegex },
        { city: 'All' },
        { city: 'All Cities' },
        { city: { $exists: false } },
        { city: '' }
      ];
    }
    const packages = await Package.find(query).sort({ createdAt: -1 });
    res.json(packages);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// CREATE package (Supports single city, multi-select targetCities, or "All Cities" generating independent city documents)
router.post('/', protect, adminOrSuperAdmin, async (req, res) => {
  try {
    const {
      name,
      slug,
      description,
      price,
      originalPrice,
      city,
      targetCities,
      createForAllCities,
      images,
      image,
      isPopular,
      pageTarget,
      features,
      serviceablePincodes
    } = req.body;

    const baseSlug = slug ? slugify(slug) : (slugify(name) || `package-${Date.now()}`);
    const packageGroupId = `pkg_grp_${baseSlug}_${Date.now().toString().slice(-4)}`;

    const isAllCities =
      createForAllCities === true ||
      String(city || '').trim().toLowerCase() === 'all cities' ||
      String(city || '').trim().toLowerCase() === 'all';

    let citiesToCreate = [];
    if (isAllCities) {
      citiesToCreate = await getActiveCityList();
    } else if (Array.isArray(targetCities) && targetCities.length > 0) {
      citiesToCreate = targetCities.map((c) => String(c).trim()).filter(Boolean);
    } else {
      citiesToCreate = [city ? String(city).trim() : 'Delhi'];
    }

    const createdDocs = [];
    for (const cityName of citiesToCreate) {
      const exists = await Package.findOne({ slug: baseSlug, city: new RegExp(`^${cityName}$`, 'i') });
      const finalSlug = exists ? `${baseSlug}-${Date.now().toString().slice(-3)}` : baseSlug;

      const pkgDoc = new Package({
        name: String(name || '').trim(),
        slug: finalSlug,
        packageGroupId,
        description,
        price: Number(price),
        originalPrice: originalPrice ? Number(originalPrice) : undefined,
        city: cityName,
        images: Array.isArray(images) ? images : [],
        image,
        isPopular: Boolean(isPopular),
        pageTarget,
        features: Array.isArray(features) ? features : [],
        serviceablePincodes: Array.isArray(serviceablePincodes) ? serviceablePincodes : []
      });

      const saved = await pkgDoc.save();
      createdDocs.push(saved);
    }

    const primaryObj = createdDocs[0].toObject();
    res.status(201).json({
      ...primaryObj,
      createdCount: createdDocs.length,
      createdPackages: createdDocs
    });
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
});

// POST /api/packages/:id/duplicate-cities
// Clones an existing package into one or multiple target cities
router.post('/:id/duplicate-cities', protect, adminOrSuperAdmin, async (req, res) => {
  try {
    const { targetCities, customPrices } = req.body;
    if (!Array.isArray(targetCities) || targetCities.length === 0) {
      return res.status(400).json({ message: 'targetCities must be a non-empty array' });
    }

    const sourcePkg = await Package.findById(req.params.id);
    if (!sourcePkg) {
      return res.status(404).json({ message: 'Source package not found' });
    }

    const baseSlug = sourcePkg.slug || slugify(sourcePkg.name) || `package-${sourcePkg._id}`;
    const groupId = sourcePkg.packageGroupId || `pkg_grp_${baseSlug}`;

    let sourceModified = false;
    if (!sourcePkg.slug) {
      sourcePkg.slug = baseSlug;
      sourceModified = true;
    }
    if (!sourcePkg.packageGroupId) {
      sourcePkg.packageGroupId = groupId;
      sourceModified = true;
    }
    if (sourceModified) {
      await sourcePkg.save();
    }

    const createdClones = [];
    const skippedCities = [];

    for (const rawCity of targetCities) {
      const targetCity = String(rawCity).trim();
      if (!targetCity) continue;

      const existing = await Package.findOne({
        $or: [
          { packageGroupId: groupId, city: new RegExp(`^${targetCity}$`, 'i') },
          { slug: baseSlug, city: new RegExp(`^${targetCity}$`, 'i') }
        ]
      });

      if (existing) {
        skippedCities.push(targetCity);
        continue;
      }

      let finalPrice = sourcePkg.price;
      if (customPrices && typeof customPrices === 'object' && customPrices[targetCity] !== undefined) {
        const parsed = Number(customPrices[targetCity]);
        if (!isNaN(parsed) && parsed > 0) {
          finalPrice = parsed;
        }
      }

      const rawObj = sourcePkg.toObject();
      delete rawObj._id;
      delete rawObj.createdAt;
      delete rawObj.updatedAt;

      const cloneDoc = new Package({
        ...rawObj,
        _id: new mongoose.Types.ObjectId(),
        slug: baseSlug,
        packageGroupId: groupId,
        city: targetCity,
        price: finalPrice
      });

      const saved = await cloneDoc.save();
      createdClones.push(saved);
    }

    res.status(201).json({
      success: true,
      packageGroupId: groupId,
      createdCount: createdClones.length,
      skippedCities,
      createdPackages: createdClones
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// UPDATE package (Independently updates only this specific city package document)
router.put('/:id', protect, adminOrSuperAdmin, async (req, res) => {
  try {
    const updateData = { ...req.body };
    if (updateData.name && !updateData.slug) {
      // Keep existing slug unless explicitly changed, or backfill if missing
      const current = await Package.findById(req.params.id);
      if (current && !current.slug) {
        updateData.slug = slugify(updateData.name);
      }
    }
    const updatedPackage = await Package.findByIdAndUpdate(req.params.id, updateData, { new: true });
    if (!updatedPackage) return res.status(404).json({ message: 'Package not found' });
    res.json(updatedPackage);
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
});

// DELETE package
router.delete('/:id', protect, adminOrSuperAdmin, async (req, res) => {
  try {
    const deletedPackage = await Package.findByIdAndDelete(req.params.id);
    if (!deletedPackage) return res.status(404).json({ message: 'Package not found' });
    res.json({ message: 'Package removed' });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

module.exports = router;
