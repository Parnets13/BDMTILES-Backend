import { Router } from 'express';
import HeroSection from '../../models/webContent/HeroSection.js';
import HomeBanner from '../../models/webContent/HomeBanner.js';
import HomeCategory from '../../models/webContent/HomeCategory.js';
import Category from '../../models/Category.js';
import Product from '../../models/Product.js';
import Testimonial from '../../models/webContent/Testimonial.js';
import MarqueeItem from '../../models/webContent/MarqueeItem.js';
import SiteSettings from '../../models/webContent/SiteSettings.js';
import DeliveryPincode from '../../models/webContent/DeliveryPincode.js';
import PincodeRequest from '../../models/webContent/PincodeRequest.js';
import TileRoom from '../../models/webContent/TileRoom.js';
import TileTypeItem from '../../models/webContent/TileTypeItem.js';
import TileSizeItem from '../../models/webContent/TileSizeItem.js';
import VideoTestimonial from '../../models/webContent/VideoTestimonial.js';
import { resolveServiceability } from '../../services/deliveryServiceability.js';

const router = Router();

// GET /api/v1/shop/content/pincodes — all active serviceable pincodes (for location picker chips)
router.get('/pincodes', async (_req, res) => {
  try {
    const pincodes = await DeliveryPincode.find({ status: 'active' })
      .select('pincode area city').sort({ sortOrder: 1, pincode: 1 }).lean();
    res.json({ success: true, data: pincodes.map((p) => ({ pincode: p.pincode, area: p.area || '', city: p.city || '' })) });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// POST /api/v1/shop/content/pincode-request — customer requests delivery to unserviceable pincode
router.post('/pincode-request', async (req, res) => {  try {
    const pincode = String(req.body?.pincode || '').trim();
    if (!/^\d{6}$/.test(pincode)) {
      return res.status(422).json({ success: false, message: 'Enter a valid 6-digit pincode.' });
    }
    // Don't create duplicates — upsert by pincode.
    await PincodeRequest.findOneAndUpdate(
      { pincode },
      {
        $set: { pincode, name: String(req.body?.name || '').trim(), phone: String(req.body?.phone || '').trim() },
        $setOnInsert: { status: 'pending' },
      },
      { upsert: true, new: true }
    );
    res.json({ success: true, message: 'Your request has been noted. We will notify you when delivery is available.' });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});
/**
 * GET /api/v1/shop/content/serviceability?pincode=560001&lat=12.97&lng=77.59
 *
 * Public. The radius-aware replacement for `/pincode/:pincode`. Accepts either a
 * pincode, a coordinate pair, or both, and reports which rule decided the answer
 * so the storefront can say "6.2 km away" only when a distance was measured.
 */
router.get('/serviceability', async (req, res) => {
  try {
    const pincode = String(req.query.pincode || '').trim();
    if (pincode && !/^\d{6}$/.test(pincode)) {
      return res.status(422).json({ success: false, message: 'Enter a valid 6-digit pincode.' });
    }
    const data = await resolveServiceability({
      pincode,
      latitude: req.query.lat,
      longitude: req.query.lng,
    });
    return res.json({ success: true, data });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
});

// Public, no auth. Used by the storefront "Deliver To" checker.
// Kept for existing callers; it now runs the same resolver as /serviceability, so
// a client that also passes ?lat=&lng= gets the radius answer instead of the
// whitelist one. The response keeps every field it had, plus `method`.
router.get('/pincode/:pincode', async (req, res) => {
  try {
    const pincode = String(req.params.pincode || '').trim();
    const data = await resolveServiceability({
      pincode,
      latitude: req.query.lat,
      longitude: req.query.lng,
    });
    return res.json({ success: true, data });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
});

const ACTIVE = { status: 'active' };
// Same visibility rule as the product listing, so a count matches what a customer can buy.
const ONLY_ONLINE = { status: 'active', onlineVisible: true };
const bySort = { sortOrder: 1, createdAt: -1 };

/**
 * Product counts for the storefront category list.
 *
 * Returns `{ perNode, perDepartment }`.
 *
 * `perNode` — how many products are filed ON each node. Counted across BOTH `category` (level 1)
 * and `subcategory` (level 2), because a product files its taxonomy in two fields; counting only
 * the first reports 0 for every subcategory.
 *
 * `perDepartment` — the DISTINCT total beneath a department. This deliberately is NOT the sum of
 * the department's own count plus its children's: a product carries its level-1 and level-2 node
 * AT THE SAME TIME, so that sum counted the same product twice (Tiles reported 8 for 4 products).
 * `countDocuments` over a single `$or` counts each product once.
 *
 * Same visibility rule as the product listing, so the number shown is the number a customer can
 * actually buy.
 */
async function productCounts(departments = []) {
  const [byCategory, bySubcategory] = await Promise.all([
    Product.aggregate([
      { $match: { ...ONLY_ONLINE, category: { $ne: null } } },
      { $group: { _id: '$category', n: { $sum: 1 } } },
    ]),
    Product.aggregate([
      { $match: { ...ONLY_ONLINE, subcategory: { $ne: null } } },
      { $group: { _id: '$subcategory', n: { $sum: 1 } } },
    ]),
  ]);

  const perNode = new Map();
  for (const row of [...byCategory, ...bySubcategory]) {
    const key = String(row._id);
    perNode.set(key, (perNode.get(key) || 0) + row.n);
  }

  const perDepartment = new Map();
  await Promise.all(departments.map(async (dept) => {
    const ids = [String(dept.id), ...(dept.childIds || [])];
    const n = await Product.countDocuments({
      ...ONLY_ONLINE,
      $or: [{ category: { $in: ids } }, { subcategory: { $in: ids } }],
    });
    perDepartment.set(String(dept.id), n);
  }));

  return { perNode, perDepartment };
}

// GET /api/v1/shop/content/categories — the taxonomy the storefront navigates by.
//
// Departments (level 1) with their categories (level 2) nested, each carrying the slug the
// website links with. One request drives the header menu, the home-page cards AND slug
// resolution, so the site cannot disagree with the admin about what exists.
//
// `bySlug` is returned as a flat index so /category/<slug> resolves in one lookup instead of
// walking the tree on every page load.
//
// Products are not included — the listing itself comes from /shop/products. This is the map,
// not the contents.
router.get('/categories', async (_req, res) => {
  try {
    const nodes = await Category.find({ status: 'active', level: { $in: [1, 2] } })
      .select('_id name slug parent level image badge sortOrder showOnHome')
      .sort({ sortOrder: 1, name: 1 })
      .lean();

    const byParent = new Map();
    for (const node of nodes) {
      if (node.level !== 2) continue;
      const key = String(node.parent);
      if (!byParent.has(key)) byParent.set(key, []);
      byParent.get(key).push({
        id: String(node._id),
        name: node.name,
        slug: node.slug || '',
        image: node.image || '',
        badge: node.badge || '',
      });
    }

    const departments = nodes
      .filter((node) => node.level === 1)
      .map((node) => ({
        id: String(node._id),
        name: node.name,
        slug: node.slug || '',
        image: node.image || '',
        badge: node.badge || '',
        // What the admin ticked in Category Management, so the home page follows their order
        // and choice rather than a list baked into the website.
        showOnHome: Boolean(node.showOnHome),
        categories: byParent.get(String(node._id)) || [],
      }));

    const bySlug = {};
    for (const node of nodes) {
      if (!node.slug) continue;
      bySlug[node.slug] = {
        id: String(node._id),
        name: node.name,
        slug: node.slug,
        level: node.level,
        image: node.image || '',
        parentId: node.parent ? String(node.parent) : null,
      };
    }

    // Real product counts, so the client never has to invent one.
    const { perNode, perDepartment } = await productCounts(
      departments.map((dept) => ({ id: dept.id, childIds: dept.categories.map((c) => c.id) })),
    );

    return res.json({
      success: true,
      data: {
        departments: departments.map((dept) => ({
          ...dept,
          productCount: perDepartment.get(String(dept.id)) || 0,
          categories: dept.categories.map((cat) => ({
            ...cat,
            productCount: perNode.get(String(cat.id)) || 0,
          })),
        })),
        bySlug,
      },
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
});

// GET /api/v1/shop/content — all active storefront home content in one call.
// Public, no auth, no branch. Consumed by the bdm-tiles-web home page.
router.get('/', async (_req, res) => {
  try {
    const [hero, banners, legacyCategories, treeDepartments, testimonials, marquee, settings, tileRooms, tileTypes, tileSizes, videoTestimonials] = await Promise.all([
      HeroSection.find(ACTIVE).sort(bySort).lean(),
      HomeBanner.find(ACTIVE).sort(bySort).lean(),
      HomeCategory.find(ACTIVE).sort(bySort).lean(),
      // The taxonomy is the source of truth now: level-1 departments flagged showOnHome.
      // HomeCategory is still queried as a fallback so the site keeps rendering before
      // the migration has run and the departments carry no flag yet.
      Category.find({ level: 1, status: 'active', showOnHome: true }).sort({ sortOrder: 1, name: 1 }).lean(),
      Testimonial.find(ACTIVE).sort(bySort).lean(),
      MarqueeItem.find(ACTIVE).sort(bySort).lean(),
      SiteSettings.findOne({ key: 'default' }).lean(),
      TileRoom.find(ACTIVE).sort(bySort).lean(),
      TileTypeItem.find(ACTIVE).sort(bySort).lean(),
      TileSizeItem.find(ACTIVE).sort(bySort).lean(),
      VideoTestimonial.find(ACTIVE).sort(bySort).lean(),
    ]);

    // Prefer the tree once it has anything to show; otherwise keep serving the legacy list.
    //
    // Tree rows carry a REAL product count. The legacy HomeCategory rows have no taxonomy id to
    // count against, so they get none rather than a misleading zero — and the client falls back
    // to hiding the badge.
    const usingTree = treeDepartments.length > 0;
    let categories = legacyCategories;
    if (usingTree) {
      // A department's total covers its children too, so they have to be loaded to count them.
      const children = await Category.find({
        parent: { $in: treeDepartments.map((d) => d._id) },
        status: 'active',
      }).select('_id parent').lean();

      const childIdsByParent = new Map();
      for (const child of children) {
        const key = String(child.parent);
        if (!childIdsByParent.has(key)) childIdsByParent.set(key, []);
        childIdsByParent.get(key).push(String(child._id));
      }

      const { perDepartment } = await productCounts(
        treeDepartments.map((dept) => ({
          id: dept._id,
          childIds: childIdsByParent.get(String(dept._id)) || [],
        })),
      );

      categories = treeDepartments.map((dept) => ({
        ...dept,
        productCount: perDepartment.get(String(dept._id)) || 0,
      }));
    }

    res.json({
      success: true,
      data: {
        siteSettings: {
          logo: settings?.logo || '',
          brandBanner: settings?.brandBanner || '',
          brandName: settings?.brandName || 'BDM TILES',
          brandTagline: settings?.brandTagline || 'BISHNOI CERAMICS',
          phoneNumber: settings?.phoneNumber || '',
          phoneLabel: settings?.phoneLabel || 'Call us',
        },
        marquee: marquee.map((m) => ({
          id: m._id,
          icon: m.icon || 'fa-circle-check',
          title: m.title,
          subtitle: m.subtitle || '',
        })),
        hero: hero.map((h) => ({
          id: h._id,
          title: h.title,
          subtitle: h.subtitle || '',
          image: h.image || '',
          ctaLabel: h.ctaLabel || '',
          ctaLink: h.ctaLink || '',
        })),
        banners: banners.map((b) => ({
          id: b._id,
          eyebrow: b.eyebrow || '',
          title: b.title,
          subtitle: b.subtitle || '',
          image: b.image || '',
          ctaLabel: b.ctaLabel || 'Shop Now',
          bgColor: b.bgColor || '',
          bgOpacity: b.bgOpacity ?? 1,
          textColor: b.textColor || '',
          size: b.size || 'small',
          overlayStyle: b.overlayStyle || 'gradient',
          gradientDirection: b.gradientDirection || 'to right',
          link: b.link || '',
        })),
        categories: categories.map((c) => ({
          id: c._id,
          name: c.name,
          slug: c.slug || '',
          image: c.image || '',
          badge: c.badge || '',
          // Real count of purchasable products. Absent on the legacy HomeCategory rows, which
          // have no taxonomy id to count against — the client hides the badge rather than
          // showing a wrong zero.
          productCount: typeof c.productCount === 'number' ? c.productCount : undefined,
        })),
        testimonials: testimonials.map((t) => ({
          id: t._id,
          name: t.name,
          image: t.image || '',
          videoUrl: t.videoUrl || '',
          badge: t.badge || '',
          badgeColor: t.badgeColor || '',
          quote: t.quote,
          caption: t.caption || '',
          rating: t.rating ?? 5,
        })),
        tileRooms: tileRooms.map((r) => ({
          id: r._id,
          name: r.name,
          icon: r.icon || 'fa-couch',
          image: r.image || '',
          query: r.query || '',
        })),
        tileTypes: tileTypes.map((t) => ({
          id: t._id,
          name: t.name,
          desc: t.desc || '',
          image: t.image || '',
          query: t.query || '',
          badge: t.badge || '',
        })),
        tileSizes: tileSizes.map((s) => ({
          id: s._id,
          label: s.label,
          sub: s.sub || 'mm',
          image: s.image || '',
          query: s.query || '',
        })),
        videoTestimonials: videoTestimonials.map((v) => ({
          id: v._id,
          name: v.name,
          badge: v.badge || '',
          badgeColor: v.badgeColor || '',
          quote: v.quote,
          caption: v.caption || '',
          thumbnail: v.thumbnail || '',
          videoUrl: v.videoUrl,
        })),
      },
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

export default router;
