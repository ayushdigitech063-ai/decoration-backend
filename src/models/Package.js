const mongoose = require('mongoose');

const packageSchema = new mongoose.Schema({
  name: { type: String, required: true },
  slug: { type: String, trim: true, lowercase: true, index: true },
  packageGroupId: { type: String, trim: true, index: true, default: '' },
  description: { type: String, required: true },
  price: { type: Number, required: true },
  originalPrice: { type: Number },
  city: { type: String, default: 'Delhi', index: true },
  images: [{ type: String }],
  image: { type: String, required: true },
  isPopular: { type: Boolean, default: false },
  pageTarget: { type: String, required: true }, // Which page this package belongs to (e.g., 'wall-decoration', 'birthday')
  features: [{ type: String }],
  serviceablePincodes: [{ type: String }] // Optional features list
}, { timestamps: true });

packageSchema.index({ slug: 1, city: 1 });
packageSchema.index({ packageGroupId: 1, city: 1 });

module.exports = mongoose.model('Package', packageSchema);
