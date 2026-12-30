// server/inventory-service.js - Production-Grade Restaurant Inventory & Indian Culinary Logic Engine
// Supports Nested Sub-Recipe Batching, Morning Commissary Production, Bar Liquid Telemetry (Exact Pegs & Draft Beer Froth Buffering),
// Dynamic Food Costing & Margin Recalculation, Central Kitchen Inter-Outlet Transfers, PO Management, Predictive Forecasting,
// and Lazy Firestore Persistence (/shops|{cafes,clients}/{storeCode}/culinary/state).

import { CONFIG } from './config.js';
import { getFirestoreAuthHeaders, getStoreCollectionName } from './sync-service.js';

// ==========================================
// 1. DATA REPOSITORIES (In-Memory with Defaults)
// ==========================================

const DEFAULT_RAW_MATERIALS = [
  // 10 Matched Ingredients for the 4 Menu Dishes
  { id: 'RM-OIL', name: 'Refined Cooking Oil', category: 'Pantry', purchase_unit: 'Litre', consumption_unit: 'Litre', conversion_factor: 1, current_stock: 40.0, min_threshold: 5.0, cost_per_unit: 135, supplier: 'Metro Cash & Carry Wholesale', unit_type: 'raw' },
  { id: 'RM-MAIDA', name: 'Wheat Flour / Maida', category: 'Grains', purchase_unit: 'kg', consumption_unit: 'kg', conversion_factor: 1, current_stock: 35.0, min_threshold: 5.0, cost_per_unit: 45, supplier: 'Metro Cash & Carry Wholesale', unit_type: 'raw' },
  { id: 'RM-POTATO', name: 'Spiced Potatoes', category: 'Produce', purchase_unit: 'kg', consumption_unit: 'kg', conversion_factor: 1, current_stock: 25.0, min_threshold: 5.0, cost_per_unit: 30, supplier: 'Kolkata Fresh Veggies Mandi', unit_type: 'raw' },
  { id: 'RM-MILK', name: 'Fresh Cow Milk', category: 'Dairy', purchase_unit: 'Litre', consumption_unit: 'Litre', conversion_factor: 1, current_stock: 40.0, min_threshold: 5.0, cost_per_unit: 64, supplier: 'Dairy Farm Co-op', unit_type: 'raw' },
  { id: 'RM-TEA-LEAVES', name: 'CTC Tea Leaves', category: 'Beverages', purchase_unit: 'kg', consumption_unit: 'kg', conversion_factor: 1, current_stock: 10.0, min_threshold: 1.0, cost_per_unit: 380, supplier: 'Assam Tea Direct', unit_type: 'raw' },
  { id: 'RM-SUGAR', name: 'Granulated Sugar', category: 'Pantry', purchase_unit: 'kg', consumption_unit: 'kg', conversion_factor: 1, current_stock: 10.0, min_threshold: 2.0, cost_per_unit: 44, supplier: 'Metro Cash & Carry Wholesale', unit_type: 'raw' },
  { id: 'RM-POULTRY', name: 'Fresh Farm Poultry', category: 'Meat', purchase_unit: 'kg', consumption_unit: 'kg', conversion_factor: 1, current_stock: 30.0, min_threshold: 4.0, cost_per_unit: 240, supplier: 'Farm Fresh Poultry', unit_type: 'raw' },
  { id: 'RM-CHICKEN', name: 'Fresh Farm Chicken (Curry Cut/Boneless)', category: 'Meat', purchase_unit: 'kg', consumption_unit: 'kg', conversion_factor: 1, current_stock: 30.0, min_threshold: 4.0, cost_per_unit: 240, supplier: 'Farm Fresh Poultry', unit_type: 'raw' },
  { id: 'RM-ONION-SPICES', name: 'Sliced Onions & Spices', category: 'Produce', purchase_unit: 'kg', consumption_unit: 'kg', conversion_factor: 1, current_stock: 20.0, min_threshold: 3.0, cost_per_unit: 50, supplier: 'Kolkata Fresh Veggies Mandi', unit_type: 'raw' },
  { id: 'RM-ONION', name: 'Red Onions', category: 'Produce', purchase_unit: 'kg', consumption_unit: 'kg', conversion_factor: 1, current_stock: 45.0, min_threshold: 12.0, cost_per_unit: 35, supplier: 'Kolkata Fresh Veggies Mandi', unit_type: 'raw' },
  { id: 'RM-COLA', name: 'Classic Cola Cans/Syrup', category: 'Beverages', purchase_unit: 'units', consumption_unit: 'units', conversion_factor: 1, current_stock: 50.0, min_threshold: 10.0, cost_per_unit: 20, supplier: 'Beverage Distributor', unit_type: 'raw' },
  { id: 'RM-CHAAT-MASALA', name: 'Chaat Masala & Lemon Spice Blend', category: 'Spices', purchase_unit: 'kg', consumption_unit: 'kg', conversion_factor: 1, current_stock: 2.0, min_threshold: 0.5, cost_per_unit: 300, supplier: 'Metro Cash & Carry Wholesale', unit_type: 'raw' },

  // Kitchen Raw Materials (Retained for Catalog Depth & Legacy Tests)
  { id: 'RM-TOMATO', name: 'Vine-Ripe Tomatoes', category: 'Produce', purchase_unit: 'kg', consumption_unit: 'kg', conversion_factor: 1, current_stock: 50.0, min_threshold: 15.0, cost_per_unit: 40, supplier: 'Kolkata Fresh Veggies Mandi', unit_type: 'raw' },
  { id: 'RM-GINGER-GARLIC', name: 'Ginger-Garlic Paste', category: 'Produce', purchase_unit: 'kg', consumption_unit: 'kg', conversion_factor: 1, current_stock: 15.0, min_threshold: 4.0, cost_per_unit: 150, supplier: 'Kolkata Fresh Veggies Mandi', unit_type: 'raw' },
  { id: 'RM-BUTTER', name: 'Dairy Butter (Amul/Dairy)', category: 'Dairy', purchase_unit: 'kg', consumption_unit: 'kg', conversion_factor: 1, current_stock: 20.0, min_threshold: 5.0, cost_per_unit: 520, supplier: 'Dairy Farm Co-op', unit_type: 'raw' },
  { id: 'RM-CREAM', name: 'Fresh Dairy Malai / Cream', category: 'Dairy', purchase_unit: 'Litre', consumption_unit: 'Litre', conversion_factor: 1, current_stock: 15.0, min_threshold: 4.0, cost_per_unit: 220, supplier: 'Dairy Farm Co-op', unit_type: 'raw' },
  { id: 'RM-PANEER', name: 'Malai Paneer Blocks', category: 'Dairy', purchase_unit: 'kg', consumption_unit: 'kg', conversion_factor: 1, current_stock: 25.0, min_threshold: 6.0, cost_per_unit: 380, supplier: 'Dairy Farm Co-op', unit_type: 'raw' },
  { id: 'RM-CASHEW', name: 'Premium Cashew Nut Paste', category: 'Dry Fruits & Spices', purchase_unit: 'kg', consumption_unit: 'kg', conversion_factor: 1, current_stock: 10.0, min_threshold: 2.5, cost_per_unit: 720, supplier: 'Metro Cash & Carry Wholesale', unit_type: 'raw' },
  { id: 'RM-KASURI-METHI', name: 'Kasuri Methi (Fenugreek Leaves)', category: 'Spices', purchase_unit: 'kg', consumption_unit: 'kg', conversion_factor: 1, current_stock: 4.0, min_threshold: 1.0, cost_per_unit: 320, supplier: 'Metro Cash & Carry Wholesale', unit_type: 'raw' },
  { id: 'RM-GARAM-MASALA', name: 'Royal Shahi Garam Masala', category: 'Spices', purchase_unit: 'kg', consumption_unit: 'kg', conversion_factor: 1, current_stock: 5.0, min_threshold: 1.5, cost_per_unit: 850, supplier: 'Metro Cash & Carry Wholesale', unit_type: 'raw' },
  { id: 'RM-KASHMIRI-MIRCH', name: 'Kashmiri Degi Mirch Powder', category: 'Spices', purchase_unit: 'kg', consumption_unit: 'kg', conversion_factor: 1, current_stock: 6.0, min_threshold: 1.5, cost_per_unit: 480, supplier: 'Metro Cash & Carry Wholesale', unit_type: 'raw' },
  { id: 'RM-BASMATI-RICE', name: 'Royal Dum Biryani Basmati Rice', category: 'Grains', purchase_unit: 'kg', consumption_unit: 'kg', conversion_factor: 1, current_stock: 60.0, min_threshold: 15.0, cost_per_unit: 115, supplier: 'Metro Cash & Carry Wholesale', unit_type: 'raw' },
  { id: 'RM-COFFEE-BEANS', name: 'Roast Arabica Coffee Beans', category: 'Beverages', purchase_unit: 'kg', consumption_unit: 'kg', conversion_factor: 1, current_stock: 8.0, min_threshold: 2.5, cost_per_unit: 750, supplier: 'Specialty Roasters', unit_type: 'raw' },

  // Liquid Telemetry (Bar & Brewery Inventory - Retained for legacy test compliance)
  { id: 'RM-WHISKY-750', name: 'Premium Blended Scotch Whisky', category: 'Bar & Spirits', purchase_unit: '750ml Bottle', consumption_unit: 'ml', conversion_factor: 750, current_stock: 3750, min_threshold: 1500, cost_per_unit: 2600, supplier: 'United Spirits Distributor', unit_type: 'spirit' },
  { id: 'RM-RUM-750', name: 'Dark Indian Spiced Rum', category: 'Bar & Spirits', purchase_unit: '750ml Bottle', consumption_unit: 'ml', conversion_factor: 750, current_stock: 4500, min_threshold: 1500, cost_per_unit: 900, supplier: 'United Spirits Distributor', unit_type: 'spirit' },
  { id: 'RM-CRAFT-BEER-KEG', name: 'German Wheat Draught Craft Beer Keg', category: 'Brewery & Kegs', purchase_unit: '50L Keg', consumption_unit: 'ml', conversion_factor: 50000, current_stock: 50000, min_threshold: 10000, cost_per_unit: 8500, supplier: 'Craft Brewery Tap Lines', unit_type: 'draught_beer', default_froth_buffer: 6.0 },
  { id: 'RM-IPA-BEER-KEG', name: 'Hazy Indian Pale Ale (IPA) Keg', category: 'Brewery & Kegs', purchase_unit: '30L Keg', consumption_unit: 'ml', conversion_factor: 30000, current_stock: 30000, min_threshold: 8000, cost_per_unit: 6200, supplier: 'Craft Brewery Tap Lines', unit_type: 'draught_beer', default_froth_buffer: 7.0 }
];

const DEFAULT_SUB_RECIPES = [
  {
    id: 'SUB-GRAVY-BASE',
    name: 'Cooking Oil / Gravy Base',
    yield_quantity: 15.0,
    yield_unit: 'Litre',
    current_stock: 15.0,
    min_threshold: 4.0,
    unit_production_cost: 95.0,
    ingredients: [
      { material_id: 'RM-OIL', quantity: 2.0, unit: 'Litre' },
      { material_id: 'RM-ONION-SPICES', quantity: 8.0, unit: 'kg' }
    ]
  },
  {
    id: 'SUB-MAK-01',
    name: 'Makhani Gravy Base (Shahi Butter Masala Gravy)',
    yield_quantity: 20.0,
    yield_unit: 'Litre',
    current_stock: 20.0,
    min_threshold: 5.0,
    ingredients: [
      { material_id: 'RM-TOMATO', quantity: 15.0, unit: 'kg' },
      { material_id: 'RM-GINGER-GARLIC', quantity: 2.0, unit: 'kg' },
      { material_id: 'RM-OIL', quantity: 1.5, unit: 'Litre' },
      { material_id: 'RM-BUTTER', quantity: 1.2, unit: 'kg' },
      { material_id: 'RM-CASHEW', quantity: 1.5, unit: 'kg' },
      { material_id: 'RM-KASHMIRI-MIRCH', quantity: 0.4, unit: 'kg' },
      { material_id: 'RM-GARAM-MASALA', quantity: 0.2, unit: 'kg' },
      { material_id: 'RM-CREAM', quantity: 1.0, unit: 'Litre' },
      { material_id: 'RM-KASURI-METHI', quantity: 0.1, unit: 'kg' }
    ]
  },
  {
    id: 'SUB-BROWN-01',
    name: 'Bhuna Onion-Tomato Gravy Base (Brown Curry Gravy)',
    yield_quantity: 15.0,
    yield_unit: 'Litre',
    current_stock: 15.0,
    min_threshold: 4.0,
    ingredients: [
      { material_id: 'RM-ONION', quantity: 12.0, unit: 'kg' },
      { material_id: 'RM-TOMATO', quantity: 6.0, unit: 'kg' },
      { material_id: 'RM-GINGER-GARLIC', quantity: 1.5, unit: 'kg' },
      { material_id: 'RM-OIL', quantity: 2.0, unit: 'Litre' },
      { material_id: 'RM-GARAM-MASALA', quantity: 0.3, unit: 'kg' },
      { material_id: 'RM-KASHMIRI-MIRCH', quantity: 0.3, unit: 'kg' }
    ]
  },
  {
    id: 'SUB-YAKHNI-01',
    name: 'Awadhi Dum Biryani Yakhni / Meat Stock Base',
    yield_quantity: 10.0,
    yield_unit: 'kg',
    current_stock: 10.0,
    min_threshold: 3.0,
    ingredients: [
      { material_id: 'RM-CHICKEN', quantity: 8.0, unit: 'kg' },
      { material_id: 'RM-ONION', quantity: 3.0, unit: 'kg' },
      { material_id: 'RM-GINGER-GARLIC', quantity: 1.0, unit: 'kg' },
      { material_id: 'RM-OIL', quantity: 1.0, unit: 'Litre' },
      { material_id: 'RM-GARAM-MASALA', quantity: 0.25, unit: 'kg' }
    ]
  },
  {
    id: 'SUB-DAL-01',
    name: 'Dal Makhani Slow-Cook Base',
    yield_quantity: 15.0,
    yield_unit: 'Litre',
    current_stock: 15.0,
    min_threshold: 4.0,
    ingredients: [
      { material_id: 'RM-BUTTER', quantity: 1.5, unit: 'kg' },
      { material_id: 'RM-CREAM', quantity: 1.0, unit: 'Litre' },
      { material_id: 'RM-TOMATO', quantity: 4.0, unit: 'kg' },
      { material_id: 'RM-GINGER-GARLIC', quantity: 0.8, unit: 'kg' }
    ]
  }
];

const DEFAULT_RECIPES = [
  {
    id: 'REC-SAMOSA',
    menu_item_id: '1',
    dish_name: 'Samosa',
    menu_category: 'Snacks',
    selling_price: 15,
    gst_percentage: 5,
    components: [
      { type: 'raw', id: 'RM-MAIDA', name: 'Wheat Flour / Maida', exact_quantity: 0.04, unit: 'kg' },
      { type: 'raw', id: 'RM-POTATO', name: 'Spiced Potatoes', exact_quantity: 0.05, unit: 'kg' },
      { type: 'raw', id: 'RM-OIL', name: 'Refined Cooking Oil', exact_quantity: 0.015, unit: 'Litre' }
    ]
  },
  {
    id: 'REC-TEA',
    menu_item_id: '2',
    dish_name: 'Tea',
    menu_category: 'Beverages',
    selling_price: 10,
    gst_percentage: 5,
    components: [
      { type: 'raw', id: 'RM-MILK', name: 'Fresh Cow Milk', exact_quantity: 0.08, unit: 'Litre' },
      { type: 'raw', id: 'RM-TEA-LEAVES', name: 'CTC Tea Leaves', exact_quantity: 0.005, unit: 'kg' },
      { type: 'raw', id: 'RM-SUGAR', name: 'Granulated Sugar', exact_quantity: 0.008, unit: 'kg' }
    ]
  },
  {
    id: 'REC-CHICKEN-CURRY',
    menu_item_id: '3',
    dish_name: 'Chicken Curry',
    menu_category: 'Main Course',
    selling_price: 140,
    gst_percentage: 5,
    components: [
      { type: 'raw', id: 'RM-POULTRY', name: 'Fresh Farm Poultry', exact_quantity: 0.18, unit: 'kg' },
      { type: 'raw', id: 'RM-ONION-SPICES', name: 'Sliced Onions & Spices', exact_quantity: 0.05, unit: 'kg' },
      { type: 'sub_recipe', id: 'SUB-GRAVY-BASE', name: 'Cooking Oil / Gravy Base', exact_quantity: 0.15, unit: 'Litre' }
    ]
  },
  {
    id: 'REC-MASALA-COKE',
    menu_item_id: '4',
    dish_name: 'Masala Coke',
    menu_category: 'Beverages',
    selling_price: 40,
    gst_percentage: 5,
    components: [
      { type: 'raw', id: 'RM-COLA', name: 'Classic Cola Cans/Syrup', exact_quantity: 1.0, unit: 'units' },
      { type: 'raw', id: 'RM-CHAAT-MASALA', name: 'Chaat Masala & Lemon Spice Blend', exact_quantity: 0.005, unit: 'kg' }
    ]
  },
  {
    id: 'REC-PBM',
    dish_name: 'Paneer Butter Masala',
    menu_category: 'Main Course',
    selling_price: 280,
    gst_percentage: 5,
    components: [
      { type: 'sub_recipe', id: 'SUB-MAK-01', name: 'Makhani Gravy Base', exact_quantity: 0.20, unit: 'Litre' },
      { type: 'raw', id: 'RM-PANEER', name: 'Malai Paneer', exact_quantity: 0.15, unit: 'kg' },
      { type: 'raw', id: 'RM-BUTTER', name: 'Dairy Butter', exact_quantity: 0.02, unit: 'kg' },
      { type: 'raw', id: 'RM-CREAM', name: 'Fresh Cream', exact_quantity: 0.02, unit: 'Litre' }
    ]
  },
  {
    id: 'REC-BC',
    dish_name: 'Butter Chicken',
    menu_category: 'Main Course',
    selling_price: 340,
    gst_percentage: 5,
    components: [
      { type: 'sub_recipe', id: 'SUB-MAK-01', name: 'Makhani Gravy Base', exact_quantity: 0.22, unit: 'Litre' },
      { type: 'raw', id: 'RM-CHICKEN', name: 'Fresh Chicken Tikka Cut', exact_quantity: 0.20, unit: 'kg' },
      { type: 'raw', id: 'RM-BUTTER', name: 'Dairy Butter', exact_quantity: 0.025, unit: 'kg' },
      { type: 'raw', id: 'RM-CREAM', name: 'Fresh Cream', exact_quantity: 0.02, unit: 'Litre' }
    ]
  },
  {
    id: 'REC-DM',
    dish_name: 'Dal Makhani',
    menu_category: 'Main Course',
    selling_price: 220,
    gst_percentage: 5,
    components: [
      { type: 'sub_recipe', id: 'SUB-DAL-01', name: 'Dal Makhani Base', exact_quantity: 0.25, unit: 'Litre' },
      { type: 'raw', id: 'RM-BUTTER', name: 'Dairy Butter', exact_quantity: 0.02, unit: 'kg' },
      { type: 'raw', id: 'RM-CREAM', name: 'Fresh Cream', exact_quantity: 0.02, unit: 'Litre' }
    ]
  },
  {
    id: 'REC-KP',
    dish_name: 'Kadhai Paneer',
    menu_category: 'Main Course',
    selling_price: 260,
    gst_percentage: 5,
    components: [
      { type: 'sub_recipe', id: 'SUB-BROWN-01', name: 'Brown Curry Gravy', exact_quantity: 0.18, unit: 'Litre' },
      { type: 'raw', id: 'RM-PANEER', name: 'Malai Paneer', exact_quantity: 0.15, unit: 'kg' },
      { type: 'raw', id: 'RM-ONION', name: 'Red Onions', exact_quantity: 0.05, unit: 'kg' },
      { type: 'raw', id: 'RM-OIL', name: 'Sunflower Oil', exact_quantity: 0.01, unit: 'Litre' }
    ]
  },
  {
    id: 'REC-BIRYANI',
    dish_name: 'Chicken Biryani',
    menu_category: 'Biryani & Rice',
    selling_price: 280,
    gst_percentage: 5,
    components: [
      { type: 'sub_recipe', id: 'SUB-YAKHNI-01', name: 'Biryani Yakhni Base', exact_quantity: 0.25, unit: 'kg' },
      { type: 'raw', id: 'RM-BASMATI-RICE', name: 'Basmati Rice', exact_quantity: 0.20, unit: 'kg' },
      { type: 'raw', id: 'RM-OIL', name: 'Sunflower Oil', exact_quantity: 0.015, unit: 'Litre' }
    ]
  },
  {
    id: 'REC-PATIALA-PEG',
    dish_name: 'Patiala Peg Whisky (60ml)',
    menu_category: 'Bar & Spirits',
    selling_price: 380,
    gst_percentage: 18,
    components: [
      { type: 'spirit', id: 'RM-WHISKY-750', name: 'Scotch Whisky', exact_quantity: 60, unit: 'ml', froth_buffer_pct: 0 }
    ]
  },
  {
    id: 'REC-SINGLE-PEG',
    dish_name: 'Single Peg Whisky (30ml)',
    menu_category: 'Bar & Spirits',
    selling_price: 210,
    gst_percentage: 18,
    components: [
      { type: 'spirit', id: 'RM-WHISKY-750', name: 'Scotch Whisky', exact_quantity: 30, unit: 'ml', froth_buffer_pct: 0 }
    ]
  },
  {
    id: 'REC-RUM-60',
    dish_name: 'Dark Rum Double Peg (60ml)',
    menu_category: 'Bar & Spirits',
    selling_price: 180,
    gst_percentage: 18,
    components: [
      { type: 'spirit', id: 'RM-RUM-750', name: 'Dark Rum', exact_quantity: 60, unit: 'ml', froth_buffer_pct: 0 }
    ]
  },
  {
    id: 'REC-BEER-MUG',
    dish_name: 'German Wheat Craft Beer Mug (500ml)',
    menu_category: 'Brewery & Draught',
    selling_price: 320,
    gst_percentage: 18,
    components: [
      { type: 'draught_beer', id: 'RM-CRAFT-BEER-KEG', name: 'German Wheat Draught Keg', exact_quantity: 500, unit: 'ml', froth_buffer_pct: 6.0 }
    ]
  },
  {
    id: 'REC-BEER-PITCHER',
    dish_name: 'German Wheat Craft Beer Pitcher (1500ml)',
    menu_category: 'Brewery & Draught',
    selling_price: 850,
    gst_percentage: 18,
    components: [
      { type: 'draught_beer', id: 'RM-CRAFT-BEER-KEG', name: 'German Wheat Draught Keg', exact_quantity: 1500, unit: 'ml', froth_buffer_pct: 5.0 }
    ]
  },
  {
    id: 'REC-IPA-GLASS',
    dish_name: 'Hazy IPA Craft Beer Glass (330ml)',
    menu_category: 'Brewery & Draught',
    selling_price: 260,
    gst_percentage: 18,
    components: [
      { type: 'draught_beer', id: 'RM-IPA-BEER-KEG', name: 'Hazy IPA Keg', exact_quantity: 330, unit: 'ml', froth_buffer_pct: 7.0 }
    ]
  },
  {
    id: 'REC-COLD-COFFEE',
    dish_name: 'Cold Coffee',
    menu_category: 'Beverages',
    selling_price: 120,
    gst_percentage: 5,
    components: [
      { type: 'raw', id: 'RM-COFFEE-BEANS', name: 'Coffee Beans', exact_quantity: 0.02, unit: 'kg' },
      { type: 'raw', id: 'RM-MILK', name: 'Cow Milk', exact_quantity: 0.22, unit: 'Litre' }
    ]
  },
  {
    id: 'REC-MASALA-CHAI',
    dish_name: 'Masala Chai',
    menu_category: 'Beverages',
    selling_price: 30,
    gst_percentage: 5,
    components: [
      { type: 'raw', id: 'RM-TEA-LEAVES', name: 'Tea Leaves', exact_quantity: 0.01, unit: 'kg' },
      { type: 'raw', id: 'RM-MILK', name: 'Cow Milk', exact_quantity: 0.12, unit: 'Litre' }
    ]
  },
  {
    id: 'REC-PANEER-ROLL',
    dish_name: 'Paneer Roll',
    menu_category: 'Snacks',
    selling_price: 130,
    gst_percentage: 5,
    components: [
      { type: 'raw', id: 'RM-PANEER', name: 'Malai Paneer', exact_quantity: 0.12, unit: 'kg' },
      { type: 'raw', id: 'RM-MAIDA', name: 'Refined Flour', exact_quantity: 0.08, unit: 'kg' },
      { type: 'raw', id: 'RM-OIL', name: 'Sunflower Oil', exact_quantity: 0.02, unit: 'Litre' }
    ]
  }
];

// Multi-tenant In-Memory Inventory Stores (LRU bounded)
const MAX_TENANT_INVENTORY_STORES = 500;
const MAX_PROCESSED_ORDER_IDS = 2000;
const MAX_CULINARY_HISTORY_ENTRIES = 200;
const MAX_CULINARY_PO_COUNT = 100;
const MAX_CULINARY_TRANSFER_COUNT = 100;
const INVENTORY_FIRESTORE_TIMEOUT_MS = 8000;
const INVENTORY_HYDRATION_TTL_MS = 120000;
const INVENTORY_NOT_FOUND_TTL_MS = 300000;
const ALLOWED_PO_STATUSES = ['Draft', 'Draft / Sent to Supplier', 'Dispatched', 'Received', 'Cancelled'];
const tenantInventoryStores = new Map();
const hydratedTenants = new Set();
const hydrationInFlight = new Map();
const tenantInventoryLocks = new Map();

function _sanitizeInventoryText(val, maxLen = 80) {
  if (val === null || val === undefined) return '';
  return String(val).replace(/[<>"'&`]/g, '').trim().slice(0, maxLen);
}

function _cloneInvValue(val) {
  if (val === null || val === undefined || typeof val !== 'object') return val;
  if (typeof structuredClone === 'function') return structuredClone(val);
  return JSON.parse(JSON.stringify(val));
}

function _captureTenantStateSnapshot(state) {
  return {
    firestoreCollection: state.firestoreCollection,
    firestoreDocId: state.firestoreDocId,
    firestoreUpdateTime: state.firestoreUpdateTime,
    hydratedAt: state.hydratedAt,
    notFoundAt: state.notFoundAt || 0,
    culinaryVersion: state.culinaryVersion,
    _dirty: state._dirty,
    rawMaterialsStore: new Map(Array.from(state.rawMaterialsStore.entries(), ([k, v]) => [k, _cloneInvValue(v)])),
    subRecipesStore: new Map(Array.from(state.subRecipesStore.entries(), ([k, v]) => [k, _cloneInvValue(v)])),
    recipesStore: new Map(Array.from(state.recipesStore.entries(), ([k, v]) => [k, _cloneInvValue(v)])),
    purchaseOrdersStore: new Map(Array.from(state.purchaseOrdersStore.entries(), ([k, v]) => [k, _cloneInvValue(v)])),
    transfersStore: new Map(Array.from(state.transfersStore.entries(), ([k, v]) => [k, _cloneInvValue(v)])),
    batchHistory: _cloneInvValue(state.batchHistory || []),
    deductionHistory: _cloneInvValue(state.deductionHistory || []),
    wastageHistory: _cloneInvValue(state.wastageHistory || []),
    restockExpensesHistory: _cloneInvValue(state.restockExpensesHistory || []),
    processedOrderIds: new Set(state.processedOrderIds || []),
    orderEditVersions: new Map(state.orderEditVersions || [])
  };
}

function _restoreTenantStateSnapshot(state, snap) {
  if (!state || !snap) return;
  state.firestoreCollection = snap.firestoreCollection;
  state.firestoreDocId = snap.firestoreDocId;
  state.firestoreUpdateTime = snap.firestoreUpdateTime;
  state.hydratedAt = snap.hydratedAt;
  state.notFoundAt = snap.notFoundAt || 0;
  state.culinaryVersion = snap.culinaryVersion;
  state._dirty = snap._dirty;
  state.rawMaterialsStore = snap.rawMaterialsStore;
  state.subRecipesStore = snap.subRecipesStore;
  state.recipesStore = snap.recipesStore;
  state.purchaseOrdersStore = snap.purchaseOrdersStore;
  state.transfersStore = snap.transfersStore;
  state.batchHistory = snap.batchHistory;
  state.deductionHistory = snap.deductionHistory;
  state.wastageHistory = snap.wastageHistory;
  state.restockExpensesHistory = snap.restockExpensesHistory;
  state.processedOrderIds = snap.processedOrderIds;
  state.orderEditVersions = snap.orderEditVersions || new Map();
}

function _withTenantLock(key, fn) {
  const prev = tenantInventoryLocks.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  const tail = next.then(() => {}, () => {});
  tenantInventoryLocks.set(key, tail);
  return next.finally(() => {
    if (tenantInventoryLocks.get(key) === tail) {
      tenantInventoryLocks.delete(key);
    }
  });
}

function normalizeTenantInventoryKey(storeCode = 'DEFAULT') {
  if (storeCode === null || storeCode === undefined || storeCode === '') return 'DEFAULT';
  const clean = String(storeCode).trim().toUpperCase();
  const lower = clean.toLowerCase();
  if (!clean || lower === '__proto__' || lower === 'constructor' || lower === 'prototype' || !/^[A-Za-z0-9_-]{2,64}$/.test(clean)) {
    return 'DEFAULT';
  }
  return clean;
}

function createEmptyTenantInventoryState(key) {
  return {
    storeCode: key,
    firestoreCollection: null,
    firestoreDocId: null,
    firestoreUpdateTime: null,
    hydratedAt: 0,
    culinaryVersion: 0,
    _dirty: false,
    rawMaterialsStore: new Map(),
    subRecipesStore: new Map(),
    recipesStore: new Map(),
    batchHistory: [],
    deductionHistory: [],
    purchaseOrdersStore: new Map(),
    transfersStore: new Map(),
    wastageHistory: [],
    restockExpensesHistory: [],
    processedOrderIds: new Set(),
    orderEditVersions: new Map()
  };
}

function getTenantState(storeCode = 'DEFAULT') {
  const key = normalizeTenantInventoryKey(storeCode);
  if (tenantInventoryStores.has(key)) {
    const existing = tenantInventoryStores.get(key);
    if (key !== 'DEFAULT') {
      tenantInventoryStores.delete(key);
      tenantInventoryStores.set(key, existing);
    }
    return existing;
  }

  while (tenantInventoryStores.size >= MAX_TENANT_INVENTORY_STORES) {
    let evicted = false;
    for (const k of tenantInventoryStores.keys()) {
      if (k !== 'DEFAULT') {
        tenantInventoryStores.delete(k);
        hydratedTenants.delete(k);
        evicted = true;
        break;
      }
    }
    if (!evicted) break;
  }

  const created = createEmptyTenantInventoryState(key);
  tenantInventoryStores.set(key, created);
  return created;
}

function _shouldSyncInventoryWithFirestore(storeCode) {
  const key = normalizeTenantInventoryKey(storeCode);
  if (!key || key === 'DEFAULT') return false;
  if (!CONFIG?.firebase?.projectId || !CONFIG?.firebase?.firestoreDatabaseId || typeof fetch !== 'function') {
    return false;
  }
  const isProd = Boolean(
    (process.env.NETLIFY || process.env.K_SERVICE || process.env.NODE_ENV === 'production') &&
    process.env.NODE_ENV !== 'test'
  );
  if (!isProd && process.env.NODE_ENV === 'test' && process.env.BILLNAW_ALLOW_TEST_INVENTORY_FIRESTORE !== '1') {
    return false;
  }
  return true;
}

function _serializeTenantInventory(state, caps = {}) {
  const poCap = caps.po ?? MAX_CULINARY_PO_COUNT;
  const trCap = caps.tr ?? MAX_CULINARY_TRANSFER_COUNT;
  const histCap = caps.hist ?? MAX_CULINARY_HISTORY_ENTRIES;
  const orderCap = caps.order ?? MAX_PROCESSED_ORDER_IDS;
  const poEntries = Array.from(state.purchaseOrdersStore.values()).slice(-poCap);
  const trEntries = Array.from(state.transfersStore.values()).slice(-trCap);
  const orderIdsArr = Array.from(state.processedOrderIds).slice(-orderCap);
  const editVerEntries = Array.from((state.orderEditVersions || new Map()).entries()).slice(-500);
  const orderEditVersionsObj = Object.create(null);
  editVerEntries.forEach(([k, v]) => { orderEditVersionsObj[k] = v; });
  return {
    version: 1,
    culinaryVersion: Number(state.culinaryVersion || 0),
    storeCode: state.storeCode,
    updatedAt: new Date().toISOString(),
    rawMaterials: Array.from(state.rawMaterialsStore.values()),
    subRecipes: Array.from(state.subRecipesStore.values()),
    recipes: Array.from(state.recipesStore.values()),
    batchHistory: (state.batchHistory || []).slice(0, histCap),
    deductionHistory: (state.deductionHistory || []).slice(0, histCap),
    purchaseOrders: poEntries,
    transfers: trEntries,
    wastageHistory: (state.wastageHistory || []).slice(0, histCap),
    restockExpensesHistory: (state.restockExpensesHistory || []).slice(0, histCap),
    processedOrderIds: orderIdsArr,
    orderEditVersions: orderEditVersionsObj
  };
}

function _applyTenantInventorySnapshot(state, snapshot) {
  if (!state || !snapshot || typeof snapshot !== 'object') return;
  if (Number.isFinite(Number(snapshot.culinaryVersion)) && Number(snapshot.culinaryVersion) >= 0) {
    state.culinaryVersion = Number(snapshot.culinaryVersion);
  } else if (snapshot.updatedAt) {
    const parsedTs = Date.parse(snapshot.updatedAt);
    if (Number.isFinite(parsedTs) && parsedTs > 0) state.culinaryVersion = parsedTs;
  }
  if (Array.isArray(snapshot.rawMaterials)) {
    state.rawMaterialsStore.clear();
    snapshot.rawMaterials.forEach(item => {
      if (item && item.id) state.rawMaterialsStore.set(String(item.id), item);
    });
  }
  if (Array.isArray(snapshot.subRecipes)) {
    state.subRecipesStore.clear();
    snapshot.subRecipes.forEach(item => {
      if (item && item.id) state.subRecipesStore.set(String(item.id), item);
    });
  }
  if (Array.isArray(snapshot.recipes)) {
    state.recipesStore.clear();
    snapshot.recipes.forEach(item => {
      if (item && item.id) state.recipesStore.set(String(item.id), item);
    });
  }
  if (Array.isArray(snapshot.purchaseOrders)) {
    state.purchaseOrdersStore.clear();
    snapshot.purchaseOrders.forEach(po => {
      if (po && po.id) state.purchaseOrdersStore.set(String(po.id), po);
    });
  }
  if (Array.isArray(snapshot.transfers)) {
    state.transfersStore.clear();
    snapshot.transfers.forEach(tr => {
      if (tr && tr.id) state.transfersStore.set(String(tr.id), tr);
    });
  }
  if (Array.isArray(snapshot.batchHistory)) state.batchHistory = snapshot.batchHistory;
  if (Array.isArray(snapshot.deductionHistory)) state.deductionHistory = snapshot.deductionHistory;
  if (Array.isArray(snapshot.wastageHistory)) state.wastageHistory = snapshot.wastageHistory;
  if (Array.isArray(snapshot.restockExpensesHistory)) state.restockExpensesHistory = snapshot.restockExpensesHistory;
  if (Array.isArray(snapshot.processedOrderIds)) {
    state.processedOrderIds = new Set(snapshot.processedOrderIds.map(String));
  }
  if (snapshot.orderEditVersions && typeof snapshot.orderEditVersions === 'object' && !Array.isArray(snapshot.orderEditVersions)) {
    const verMap = new Map();
    Object.entries(snapshot.orderEditVersions).forEach(([k, v]) => {
      const n = Number(v);
      if (k && Number.isInteger(n) && n >= 1) verMap.set(String(k).slice(0, 80), n);
    });
    state.orderEditVersions = verMap;
  }
}

export function resetAllInventoryMemoryForTest() {
  tenantInventoryStores.clear();
  hydratedTenants.clear();
  hydrationInFlight.clear();
  clearInventoryStore('DEFAULT');
}

/**
 * Lazy per-tenant Firestore hydration (runs ONLY when authorized Admin/Manager/Cashier hits /api/inventory/*).
 * Supports shops/*, cafes/*, and clients/* existing store collections cleanly.
 */
export async function ensureTenantInventoryHydrated(storeCode = 'DEFAULT') {
  const key = normalizeTenantInventoryKey(storeCode);
  if (!key || key === 'DEFAULT') return false;

  const isServerlessRuntime = Boolean(process.env.NETLIFY || process.env.K_SERVICE);
  if (hydratedTenants.has(key)) {
    const existingState = getTenantState(key);
    const effectiveTtlMs = (existingState.notFoundAt > 0 && !existingState.firestoreCollection)
      ? INVENTORY_NOT_FOUND_TTL_MS
      : INVENTORY_HYDRATION_TTL_MS;
    const staleServerless = isServerlessRuntime &&
      !existingState._dirty &&
      existingState.hydratedAt > 0 &&
      (Date.now() - existingState.hydratedAt) > effectiveTtlMs;
    if (!staleServerless) return true;
    hydratedTenants.delete(key);
  }
  if (!_shouldSyncInventoryWithFirestore(key)) {
    hydratedTenants.add(key);
    return false;
  }
  if (hydrationInFlight.has(key)) {
    return hydrationInFlight.get(key);
  }

  const work = (async () => {
    const state = getTenantState(key);
    const rawClean = (storeCode !== null && storeCode !== undefined) ? String(storeCode).trim() : '';
    const rawLower = rawClean.toLowerCase();
    const docIds = Array.from(new Set([
      ...(rawClean && rawLower !== '__proto__' && rawLower !== 'constructor' && rawLower !== 'prototype' && /^[A-Za-z0-9_-]{2,64}$/.test(rawClean)
        ? [rawClean]
        : []),
      key
    ]));
    const primaryColl = getStoreCollectionName(key);
    const colls = Array.from(new Set([primaryColl, 'shops', 'cafes', 'clients']));
    const base = `https://firestore.googleapis.com/v1/projects/${CONFIG.firebase.projectId}/databases/${CONFIG.firebase.firestoreDatabaseId}/documents`;

    try {
      let fsAuthHeaders = {};
      try {
        fsAuthHeaders = await getFirestoreAuthHeaders();
      } catch (_) {
        const authErr = new Error('Culinary inventory authentication temporarily unavailable');
        authErr.status = 503;
        authErr.temporaryUnavailable = true;
        authErr.inventoryUnavailable = true;
        throw authErr;
      }

      let hadTransientError = false;
      for (const coll of colls) {
        for (const docId of docIds) {
          let tid = null;
          try {
            const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
            if (ctrl) tid = setTimeout(() => { try { ctrl.abort(); } catch (_) {} }, INVENTORY_FIRESTORE_TIMEOUT_MS);
            const url = `${base}/${coll}/${encodeURIComponent(docId)}/culinary/state`;
            const res = await fetch(url, {
              method: 'GET',
              headers: { ...fsAuthHeaders },
              ...(ctrl ? { signal: ctrl.signal } : {})
            });
            if (!res) {
              hadTransientError = true;
              break;
            }
            if (res.status === 404) continue;
            if (!res.ok) {
              hadTransientError = true;
              break;
            }
            const doc = (res.json && typeof res.json === 'function') ? await res.json().catch(() => null) : null;
            const payloadStr = doc?.fields?.payloadJson?.stringValue;
            if (payloadStr) {
              const parsed = JSON.parse(payloadStr);
              if (!state._dirty) {
                _applyTenantInventorySnapshot(state, parsed);
              }
              state.firestoreCollection = coll;
              state.firestoreDocId = docId;
              state.firestoreUpdateTime = doc?.updateTime || null;
              state.notFoundAt = 0;
              state.hydratedAt = Date.now();
              hydratedTenants.add(key);
              return true;
            }
            state.firestoreCollection = coll;
            state.firestoreDocId = docId;
            state.firestoreUpdateTime = doc?.updateTime || null;
            state.notFoundAt = 0;
            state.hydratedAt = Date.now();
            hydratedTenants.add(key);
            return false;
          } catch (_) {
            hadTransientError = true;
            break;
          } finally {
            if (tid) clearTimeout(tid);
          }
        }
        if (hadTransientError) break;
      }

      const rawValidDocId = (rawClean && rawLower !== '__proto__' && rawLower !== 'constructor' && rawLower !== 'prototype' && /^[A-Za-z0-9_-]{2,64}$/.test(rawClean))
        ? rawClean
        : '';

      if (hadTransientError) {
        const err = new Error('Culinary inventory temporarily unavailable');
        err.status = 503;
        err.temporaryUnavailable = true;
        err.inventoryUnavailable = true;
        throw err;
      }
      if (!state.firestoreDocId && rawValidDocId) {
        state.firestoreDocId = rawValidDocId;
      }
      state.notFoundAt = Date.now();
      state.hydratedAt = state.notFoundAt;
      hydratedTenants.add(key);
      return false;
    } finally {
      hydrationInFlight.delete(key);
    }
  })();

  hydrationInFlight.set(key, work);
  return work;
}

/**
 * Persists a tenant's Culinary Inventory state to Firestore ({collection}/{storeCode}/culinary/state).
 */
export async function persistTenantInventory(storeCode = 'DEFAULT') {
  const key = normalizeTenantInventoryKey(storeCode);
  const state = getTenantState(key);
  const rawClean = (storeCode !== null && storeCode !== undefined) ? String(storeCode).trim() : '';
  const rawLower = rawClean.toLowerCase();
  if (!state.firestoreDocId && rawClean && rawLower !== '__proto__' && rawLower !== 'constructor' && rawLower !== 'prototype' && /^[A-Za-z0-9_-]{2,64}$/.test(rawClean)) {
    state.firestoreDocId = rawClean;
  }
  if (!_shouldSyncInventoryWithFirestore(key)) {
    hydratedTenants.add(key);
    return false;
  }
  state._dirty = true;

  const base = `https://firestore.googleapis.com/v1/projects/${CONFIG.firebase.projectId}/databases/${CONFIG.firebase.firestoreDatabaseId}/documents`;
  const targetColl = state.firestoreCollection || getStoreCollectionName(key);
  const docId = state.firestoreDocId || key;

  // Enforce true UTF-8 byte cap safely below Firestore's 1 MiB document limit
  const capTiers = [
    {},
    { hist: 50, po: 50, tr: 50, order: 500 },
    { hist: 20, po: 25, tr: 25, order: 250 },
    { hist: 5, po: 10, tr: 10, order: 100 }
  ];
  let snapshot = null;
  let payloadJson = '';
  for (const tier of capTiers) {
    snapshot = _serializeTenantInventory(state, tier);
    payloadJson = JSON.stringify(snapshot);
    if (Buffer.byteLength(payloadJson, 'utf8') <= 900000) break;
  }

  let tid = null;
  try {
    const fsAuthHeaders = await getFirestoreAuthHeaders();
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    if (ctrl) tid = setTimeout(() => { try { ctrl.abort(); } catch (_) {} }, INVENTORY_FIRESTORE_TIMEOUT_MS);
    const casQuery = state.firestoreUpdateTime
      ? `?currentDocument.updateTime=${encodeURIComponent(state.firestoreUpdateTime)}`
      : (state.notFoundAt > 0 ? '?currentDocument.exists=false' : '');
    state._lastPersistFailure = null;
    const res = await fetch(`${base}/${targetColl}/${encodeURIComponent(docId)}/culinary/state${casQuery}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...fsAuthHeaders },
      body: JSON.stringify({
        fields: {
          storeCode: { stringValue: docId },
          updatedAt: { stringValue: snapshot.updatedAt },
          payloadJson: { stringValue: payloadJson }
        }
      }),
      ...(ctrl ? { signal: ctrl.signal } : {})
    });
    if (!res || !res.ok) {
      const status = Number(res?.status || 0);
      let errBody = '';
      if (res && typeof res.text === 'function') {
        try { errBody = await res.text(); } catch (_) {}
      }
      const hadCasGuard = Boolean(state.firestoreUpdateTime || state.notFoundAt > 0);
      const casConflict = Boolean(
        hadCasGuard &&
        (status === 409 || status === 412 || (status === 400 && /FAILED_PRECONDITION|ALREADY_EXISTS|precondition|updateTime|exists/i.test(errBody)))
      );
      if (casConflict && state.notFoundAt > 0) {
        state.notFoundAt = 0;
        hydratedTenants.delete(key);
      }
      state._lastPersistFailure = { status, casConflict };
      return false;
    }
    const savedDoc = (res.json && typeof res.json === 'function') ? await res.json().catch(() => null) : null;
    state.firestoreCollection = targetColl;
    state.firestoreDocId = docId;
    if (savedDoc && savedDoc.updateTime) {
      state.firestoreUpdateTime = savedDoc.updateTime;
    }
    state._lastPersistFailure = null;
    state._dirty = false;
    state.notFoundAt = 0;
    state.hydratedAt = Date.now();
    hydratedTenants.add(key);
    return true;
  } catch (err) {
    state._lastPersistFailure = { status: 0, casConflict: false };
    console.warn(`[Culinary Persist] Cloud save notice (${key}):`, err?.message || err);
    return false;
  } finally {
    if (tid) clearTimeout(tid);
  }
}

export async function persistTenantInventoryOrThrow(storeCode = 'DEFAULT') {
  const key = normalizeTenantInventoryKey(storeCode);
  if (!_shouldSyncInventoryWithFirestore(key)) return false;
  const ok = await persistTenantInventory(storeCode);
  if (!ok) {
    const state = getTenantState(key);
    const failureMeta = state._lastPersistFailure || null;
    state._lastPersistFailure = null;
    state._dirty = false;
    state.firestoreUpdateTime = null;
    hydratedTenants.delete(key);
    const err = new Error('Unable to persist culinary inventory update to cloud; please retry.');
    err.status = 503;
    err.temporaryUnavailable = true;
    err.inventoryUnavailable = true;
    if (failureMeta && failureMeta.casConflict === true) {
      err.casConflict = true;
    }
    throw err;
  }
  return true;
}

export async function executeTenantInventoryRead(storeCode = 'DEFAULT', readerFn) {
  const key = normalizeTenantInventoryKey(storeCode);
  return _withTenantLock(key, async () => {
    await ensureTenantInventoryHydrated(storeCode);
    return readerFn(storeCode);
  });
}

export async function executeTenantInventoryMutation(storeCode = 'DEFAULT', mutatorFn) {
  const key = normalizeTenantInventoryKey(storeCode);
  const MAX_CAS_ATTEMPTS = 3;
  return _withTenantLock(key, async () => {
    for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
      await ensureTenantInventoryHydrated(storeCode);
      const state = getTenantState(key);
      const rollbackSnap = _captureTenantStateSnapshot(state);
      try {
        const result = await mutatorFn(storeCode);
        if (result && result.status >= 200 && result.status < 300) {
          if (!result.data?.deduplicated && !result.data?.skipped) {
            state.culinaryVersion = Math.max(Date.now(), Number(state.culinaryVersion || 0) + 1);
            await persistTenantInventoryOrThrow(storeCode);
          }
          if (result.data && typeof result.data === 'object') {
            result.data.culinary_version = Number(state.culinaryVersion || 0);
            result.data.has_recipes = state.recipesStore.size > 0;
            result.data.has_culinary_data = Boolean(
              state.rawMaterialsStore.size || state.subRecipesStore.size || state.recipesStore.size
            );
          }
        }
        return result;
      } catch (err) {
        _restoreTenantStateSnapshot(state, rollbackSnap);
        state._dirty = false;
        hydratedTenants.delete(key);
        if (err && err.casConflict === true) {
          state.firestoreUpdateTime = null;
          if (attempt < MAX_CAS_ATTEMPTS - 1) {
            await new Promise((resolve) => setTimeout(resolve, 40 * (attempt + 1)));
            continue;
          }
        }
        throw err;
      }
    }
  });
}

/**
 * Clears inventory stores for a specific tenant to an empty state.
 */
export function clearInventoryStore(storeCode = 'DEFAULT') {
  const key = normalizeTenantInventoryKey(storeCode);
  hydratedTenants.delete(key);
  const state = getTenantState(key);
  state._dirty = false;
  state.culinaryVersion = 0;
  state.rawMaterialsStore.clear();
  state.subRecipesStore.clear();
  state.recipesStore.clear();
  state.batchHistory = [];
  state.deductionHistory = [];
  state.purchaseOrdersStore.clear();
  state.transfersStore.clear();
  state.wastageHistory = [];
  state.restockExpensesHistory = [];
  state.processedOrderIds.clear();
}

/**
 * Resets a tenant store to default seed data (useful for test isolation).
 */
export function resetInventoryStore(storeCode = 'DEFAULT') {
  clearInventoryStore(storeCode);
  const state = getTenantState(storeCode);

  DEFAULT_RAW_MATERIALS.forEach(item => {
    state.rawMaterialsStore.set(item.id, JSON.parse(JSON.stringify(item)));
  });

  DEFAULT_SUB_RECIPES.forEach(item => {
    state.subRecipesStore.set(item.id, JSON.parse(JSON.stringify(item)));
  });

  DEFAULT_RECIPES.forEach(item => {
    state.recipesStore.set(item.id, JSON.parse(JSON.stringify(item)));
  });

  // Seed default PO
  const seedPo = {
    id: 'PO-2026-001',
    po_number: 'PO-2026-001',
    vendor_name: 'Metro Cash & Carry Wholesale',
    status: 'Dispatched',
    created_at: new Date(Date.now() - 86400000).toISOString(),
    expected_delivery: new Date(Date.now() + 86400000).toISOString().split('T')[0],
    items: [
      { material_id: 'RM-TOMATO', name: 'Vine-Ripe Tomatoes', quantity: 30, unit: 'kg', unit_price: 40, line_total: 1200 },
      { material_id: 'RM-BASMATI-RICE', name: 'Royal Dum Biryani Basmati Rice', quantity: 50, unit: 'kg', unit_price: 115, line_total: 5750 }
    ],
    subtotal: 6950,
    tax: 347.5,
    total: 7297.5
  };
  state.purchaseOrdersStore.set(seedPo.id, seedPo);

  // Seed default inter-outlet transfer
  const seedTransfer = {
    id: 'TRF-2026-001',
    from_outlet: 'Central Kitchen Commissary (Central Kolkata)',
    to_outlet: 'Park Street Bistro & Dine-In',
    status: 'Dispatched',
    dispatched_at: new Date().toISOString(),
    items: [
      { type: 'sub_recipe', id: 'SUB-MAK-01', name: 'Makhani Gravy Base', quantity: 10, unit: 'Litre' },
      { type: 'raw', id: 'RM-PANEER', name: 'Malai Paneer Blocks', quantity: 10, unit: 'kg' }
    ]
  };
  state.transfersStore.set(seedTransfer.id, seedTransfer);
}

// Initial state: Start clean with zero dummy seed data for live operations.
// Automated test suites explicitly call resetInventoryStore() for test fixtures.
clearInventoryStore();

// ==========================================
// 2. RAW MATERIALS MANAGEMENT
// ==========================================

export function getRawMaterials(storeCode = 'DEFAULT') {
  const state = getTenantState(storeCode);
  return Array.from(state.rawMaterialsStore.values());
}

function isValidEntityId(id) {
  if (typeof id !== 'string') return false;
  const clean = id.trim();
  const lower = clean.toLowerCase();
  if (!clean || clean === '.' || clean === '..' || clean.includes('..')) return false;
  if (lower === '__proto__' || lower === 'constructor' || lower === 'prototype') return false;
  return /^[A-Za-z0-9_.-]{1,64}$/.test(clean);
}

export function addRawMaterial(material, storeCode = 'DEFAULT') {
  const rawInput = (material && typeof material === 'object' && material.material && typeof material.material === 'object')
    ? material.material
    : material;
  if (!rawInput || typeof rawInput !== 'object' || (!rawInput.id && !rawInput.name)) {
    return { status: 400, data: { success: false, error: 'Valid material is required' } };
  }

  const parseNonNeg = (val, fallback) => {
    if (val === undefined || val === null || val === '') return fallback;
    const n = Number(val);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  };

  if (rawInput.id !== undefined && rawInput.id !== null && String(rawInput.id).trim() !== '') {
    if (!isValidEntityId(String(rawInput.id))) {
      return { status: 400, data: { success: false, error: 'Invalid material ID characters' } };
    }
  }

  const nameStr = _sanitizeInventoryText(rawInput.name || rawInput.id || '', 80);
  const matId = String(
    rawInput.id ||
    ('RM-' + nameStr.toUpperCase().replace(/[^A-Z0-9]/g, '-').slice(0, 20) + '-' + Date.now().toString().slice(-4))
  ).trim();
  if (!matId) return { status: 400, data: { success: false, error: 'Valid material is required' } };

  const safeUnit = _sanitizeInventoryText(rawInput.consumption_unit || rawInput.unit || 'unit', 24) || 'unit';
  const safePurchaseUnit = _sanitizeInventoryText(rawInput.purchase_unit || safeUnit, 24) || safeUnit;
  const rawFroth = Number(rawInput.default_froth_buffer);
  const safeFrothBuffer = (Number.isFinite(rawFroth) && rawFroth >= 0 && rawFroth <= 100) ? rawFroth : 6;
  const allowedUnitTypes = ['raw', 'spirit', 'draught_beer'];
  const rawUnitType = String(rawInput.unit_type || '').trim();
  const isBeerFlag = Boolean(rawInput.is_beer || rawInput.isBeer || rawUnitType === 'draught_beer');

  const normalized = {
    id: matId,
    name: nameStr || matId,
    category: _sanitizeInventoryText(rawInput.category || 'Raw Material', 48) || 'Raw Material',
    unit: safeUnit,
    unit_type: allowedUnitTypes.includes(rawUnitType) ? rawUnitType : (isBeerFlag ? 'draught_beer' : 'raw'),
    consumption_unit: safeUnit,
    purchase_unit: safePurchaseUnit,
    conversion_factor: parseNonNeg(rawInput.conversion_factor ?? rawInput.conversionFactor, 1) || 1,
    current_stock: parseNonNeg(rawInput.current_stock ?? rawInput.currentStock, 0),
    min_threshold: parseNonNeg(rawInput.min_threshold ?? rawInput.minThreshold, 2),
    cost_per_unit: parseNonNeg(rawInput.cost_per_unit ?? rawInput.costPerUnit, 0),
    default_froth_buffer: safeFrothBuffer,
    is_beer: isBeerFlag,
    supplier: _sanitizeInventoryText(rawInput.supplier || rawInput.vendor_name || '', 80)
  };

  const state = getTenantState(storeCode);
  state.rawMaterialsStore.set(matId, normalized);
  return { status: 200, data: { success: true, material: normalized } };
}

export function updateRawMaterial(materialId, updates, storeCode = 'DEFAULT') {
  const cleanId = String(materialId || '').trim();
  if (!isValidEntityId(cleanId)) {
    return { status: 400, data: { success: false, error: 'Invalid material ID' } };
  }
  const state = getTenantState(storeCode);
  const existing = state.rawMaterialsStore.get(cleanId);
  if (!existing) {
    return { status: 404, data: { success: false, error: `Raw material ${cleanId} not found` } };
  }
  const rawInput = (updates && typeof updates === 'object' && updates.material && typeof updates.material === 'object')
    ? updates.material
    : (updates || {});
  const parseNonNegStrict = (val, fallback, label) => {
    if (val === undefined || val === null || val === '') return { ok: true, value: fallback };
    if (typeof val === 'boolean' || (typeof val === 'string' && val.trim() === '')) {
      return { ok: false, error: `Invalid ${label} value` };
    }
    const n = Number(val);
    if (!Number.isFinite(n) || n < 0) {
      return { ok: false, error: `${label} must be a non-negative finite number` };
    }
    return { ok: true, value: n };
  };
  const stockParsed = parseNonNegStrict(rawInput.current_stock ?? rawInput.currentStock, existing.current_stock, 'current_stock');
  if (!stockParsed.ok) return { status: 400, data: { success: false, error: stockParsed.error } };
  const minParsed = parseNonNegStrict(rawInput.min_threshold ?? rawInput.minThreshold, existing.min_threshold, 'min_threshold');
  if (!minParsed.ok) return { status: 400, data: { success: false, error: minParsed.error } };
  const costParsed = parseNonNegStrict(rawInput.cost_per_unit ?? rawInput.costPerUnit, existing.cost_per_unit, 'cost_per_unit');
  if (!costParsed.ok) return { status: 400, data: { success: false, error: costParsed.error } };
  let nextConversion = existing.conversion_factor;
  if (rawInput.conversion_factor !== undefined && rawInput.conversion_factor !== null && rawInput.conversion_factor !== '') {
    const cf = typeof rawInput.conversion_factor === 'boolean' ? NaN : Number(rawInput.conversion_factor);
    if (!Number.isFinite(cf) || cf <= 0) {
      return { status: 400, data: { success: false, error: 'conversion_factor must be a positive finite number' } };
    }
    nextConversion = cf;
  }
  const nextUnit = (rawInput.consumption_unit || rawInput.unit)
    ? _sanitizeInventoryText(rawInput.consumption_unit || rawInput.unit, 24)
    : existing.consumption_unit;
  const nextPurchaseUnit = rawInput.purchase_unit
    ? _sanitizeInventoryText(rawInput.purchase_unit, 24)
    : (rawInput.unit ? nextUnit : existing.purchase_unit);
  const updated = {
    ...existing,
    name: rawInput.name !== undefined ? (_sanitizeInventoryText(rawInput.name, 80) || existing.name) : existing.name,
    category: rawInput.category !== undefined ? (_sanitizeInventoryText(rawInput.category, 48) || existing.category) : existing.category,
    unit: nextUnit || existing.unit,
    consumption_unit: nextUnit || existing.consumption_unit,
    purchase_unit: nextPurchaseUnit || existing.purchase_unit,
    conversion_factor: nextConversion,
    current_stock: stockParsed.value,
    min_threshold: minParsed.value,
    cost_per_unit: costParsed.value,
    supplier: rawInput.supplier !== undefined ? _sanitizeInventoryText(rawInput.supplier, 80) : existing.supplier
  };
  state.rawMaterialsStore.set(cleanId, updated);
  syncStockAliases(state, cleanId, updated.current_stock);
  return { status: 200, data: { success: true, material: updated } };
}

export function deleteRawMaterial(materialId, { force = false } = {}, storeCode = 'DEFAULT') {
  const cleanId = String(materialId || '').trim();
  if (!isValidEntityId(cleanId)) {
    return { status: 400, data: { success: false, error: 'Invalid material ID' } };
  }
  const state = getTenantState(storeCode);
  if (!state.rawMaterialsStore.has(cleanId)) {
    return { status: 404, data: { success: false, error: `Raw material ${cleanId} not found` } };
  }
  const refSubRecipes = [];
  for (const sub of state.subRecipesStore.values()) {
    if (Array.isArray(sub.ingredients) && sub.ingredients.some(ing => ing && ing.material_id === cleanId)) {
      refSubRecipes.push(sub.name);
    }
  }
  const refRecipes = [];
  for (const rec of state.recipesStore.values()) {
    if (Array.isArray(rec.components) && rec.components.some(c => c && c.type !== 'sub_recipe' && c.id === cleanId)) {
      refRecipes.push(rec.dish_name);
    }
  }
  const refCount = refSubRecipes.length + refRecipes.length;
  const referencedBy = { sub_recipes: refSubRecipes, recipes: refRecipes };
  if (refCount > 0 && !force) {
    const refLabels = [
      ...refSubRecipes.map(n => `Morning Prep: ${n}`),
      ...refRecipes.map(n => `Dish Recipe: ${n}`)
    ];
    return {
      status: 409,
      data: {
        success: false,
        error: `Raw material is used in ${refLabels.join(', ')}. Confirm force delete to remove it.`,
        referencedBy
      }
    };
  }
  state.rawMaterialsStore.delete(cleanId);
  if (force && refCount > 0) {
    for (const sub of state.subRecipesStore.values()) {
      if (Array.isArray(sub.ingredients)) {
        sub.ingredients = sub.ingredients.filter(ing => !ing || ing.material_id !== cleanId);
      }
    }
    for (const rec of state.recipesStore.values()) {
      if (Array.isArray(rec.components)) {
        rec.components = rec.components.filter(c => !c || c.type === 'sub_recipe' || c.id !== cleanId);
      }
    }
  }
  return { status: 200, data: { success: true, deletedId: cleanId, referencedBy } };
}

export function updateRawMaterialStock(materialId, adjustment, isAbsolute = false, storeCode = 'DEFAULT') {
  if (!isValidEntityId(String(materialId || ''))) {
    return { status: 400, data: { success: false, error: 'Invalid raw material ID' } };
  }
  const state = getTenantState(storeCode);
  const item = state.rawMaterialsStore.get(materialId);
  if (!item) return { status: 404, data: { success: false, error: 'Raw material not found' } };

  const qty = parseFloat(adjustment);
  if (isNaN(qty)) return { status: 400, data: { success: false, error: 'Invalid quantity adjustment' } };

  if (isAbsolute) {
    item.current_stock = Math.max(0, Math.round(qty * 100) / 100);
  } else {
    item.current_stock = Math.max(0, Math.round((item.current_stock + qty) * 100) / 100);
  }

  return { status: 200, data: { success: true, item } };
}

export function updateRawMaterialPrice(materialId, newPrice, storeCode = 'DEFAULT') {
  if (!isValidEntityId(String(materialId || ''))) {
    return { status: 400, data: { success: false, error: 'Invalid raw material ID' } };
  }
  const state = getTenantState(storeCode);
  const item = state.rawMaterialsStore.get(materialId);
  if (!item) return { status: 404, data: { success: false, error: 'Raw material not found' } };

  const price = parseFloat(newPrice);
  if (isNaN(price) || price < 0) return { status: 400, data: { success: false, error: 'Invalid price value' } };

  const oldPrice = item.cost_per_unit;
  item.cost_per_unit = price;

  // Immediately recalculate dish margin impacts
  const liveCosting = calculateDishCosting(storeCode);

  return {
    status: 200,
    data: {
      success: true,
      materialId,
      name: item.name,
      oldPrice,
      newPrice: price,
      costingImpact: liveCosting
    }
  };
}

// ==========================================
// 3. MORNING BATCHING & SUB-RECIPE COMPOSITION ENGINE
// ==========================================

export function getSubRecipes(storeCode = 'DEFAULT') {
  const state = getTenantState(storeCode);
  const recipes = Array.from(state.subRecipesStore.values());

  return recipes.map(sub => {
    let batchCost = 0;
    const enrichedIngredients = sub.ingredients.map(ing => {
      const rm = state.rawMaterialsStore.get(ing.material_id);
      const unitCost = rm ? rm.cost_per_unit : 0;
      const ingCost = unitCost * ing.quantity;
      batchCost += ingCost;
      return {
        ...ing,
        material_name: rm ? rm.name : ing.material_id,
        available_stock: rm ? rm.current_stock : 0,
        unit_cost: unitCost,
        ingredient_total_cost: Math.round(ingCost * 100) / 100
      };
    });

    const unitProductionCost = sub.yield_quantity > 0 ? (batchCost / sub.yield_quantity) : 0;

    return {
      ...sub,
      ingredients: enrichedIngredients,
      batch_raw_cost: Math.round(batchCost * 100) / 100,
      unit_production_cost: Math.round(unitProductionCost * 100) / 100
    };
  });
}

export function saveSubRecipe(subRecipeData, storeCode = 'DEFAULT') {
  const rawInput = (subRecipeData && typeof subRecipeData === 'object' && subRecipeData.sub_recipe && typeof subRecipeData.sub_recipe === 'object')
    ? subRecipeData.sub_recipe
    : (subRecipeData || {});
  const explicitId = (subRecipeData && subRecipeData.id ? String(subRecipeData.id).trim() : '') || (rawInput.id ? String(rawInput.id).trim() : '');
  if (explicitId && !isValidEntityId(explicitId)) {
    return { status: 400, data: { success: false, error: 'Invalid sub-recipe ID characters' } };
  }
  const state = getTenantState(storeCode);
  const existing = explicitId ? state.subRecipesStore.get(explicitId) : null;
  const nameStr = _sanitizeInventoryText(rawInput.name || existing?.name || '', 80);
  if (!nameStr) {
    return { status: 400, data: { success: false, error: 'Morning prep name is required' } };
  }
  const subId = explicitId || ('SUB-' + nameStr.toUpperCase().replace(/[^A-Z0-9]/g, '-').slice(0, 18) + '-' + Date.now().toString().slice(-4));

  const rawYield = parseFloat(rawInput.yield_quantity ?? rawInput.yieldQuantity);
  const yieldQuantity = Number.isFinite(rawYield) && rawYield > 0 ? rawYield : (existing?.yield_quantity || 1);
  const yieldUnit = _sanitizeInventoryText(rawInput.yield_unit || rawInput.yieldUnit || existing?.yield_unit || 'Litre', 24) || 'Litre';
  const rawMin = parseFloat(rawInput.min_threshold ?? rawInput.minThreshold);
  const minThreshold = Number.isFinite(rawMin) && rawMin >= 0 ? rawMin : (existing?.min_threshold ?? 1);
  const category = _sanitizeInventoryText(rawInput.category || existing?.category || 'Gravy / Sauce', 48) || 'Gravy / Sauce';

  const rawIngredients = rawInput.ingredients !== undefined
    ? (Array.isArray(rawInput.ingredients) ? rawInput.ingredients : [])
    : (Array.isArray(existing?.ingredients) ? existing.ingredients : []);
  const ingredients = [];
  for (const ing of rawIngredients) {
    if (!ing || typeof ing !== 'object') continue;
    const matId = String(ing.material_id || ing.id || '').trim();
    const qty = parseFloat(ing.quantity ?? ing.qty ?? 0);
    if (!matId || !Number.isFinite(qty) || qty <= 0) continue;
    if (!isValidEntityId(matId)) {
      return { status: 400, data: { success: false, error: 'Invalid ingredient material ID' } };
    }
    const rm = state.rawMaterialsStore.get(matId);
    ingredients.push({
      material_id: matId,
      quantity: Math.round(qty * 1000) / 1000,
      unit: _sanitizeInventoryText(ing.unit || rm?.consumption_unit || rm?.unit || 'unit', 24) || 'unit'
    });
  }

  let batchCost = 0;
  ingredients.forEach(ing => {
    const rm = state.rawMaterialsStore.get(ing.material_id);
    if (rm) batchCost += (rm.cost_per_unit || 0) * ing.quantity;
  });
  const unitProductionCost = yieldQuantity > 0 ? Math.round((batchCost / yieldQuantity) * 100) / 100 : 0;

  const normalized = {
    id: subId,
    name: nameStr,
    category,
    yield_quantity: yieldQuantity,
    yield_unit: yieldUnit,
    current_stock: existing ? existing.current_stock : 0,
    min_threshold: minThreshold,
    ingredients,
    unit_production_cost: unitProductionCost,
    updated_at: new Date().toISOString()
  };
  state.subRecipesStore.set(subId, normalized);

  let batchResult = null;
  if (rawInput.produceNow === true || subRecipeData?.produceNow === true) {
    const prodRes = produceMorningBatch(subId, yieldQuantity, storeCode);
    if (prodRes.status === 200) {
      batchResult = prodRes.data;
    } else {
      batchResult = { warning: prodRes.data?.error || 'Saved prep formula; raw stock insufficient for immediate batch.' };
    }
  }

  const enriched = getSubRecipes(storeCode).find(s => s.id === subId) || normalized;
  return {
    status: 200,
    data: {
      success: true,
      sub_recipe: enriched,
      ...(batchResult ? { batch_production: batchResult } : {})
    }
  };
}

export function deleteSubRecipe(subRecipeId, { force = false } = {}, storeCode = 'DEFAULT') {
  const cleanId = String(subRecipeId || '').trim();
  if (!isValidEntityId(cleanId)) {
    return { status: 400, data: { success: false, error: 'Invalid sub-recipe ID' } };
  }
  const state = getTenantState(storeCode);
  if (!state.subRecipesStore.has(cleanId)) {
    return { status: 404, data: { success: false, error: `Morning prep ${cleanId} not found` } };
  }
  const refRecipes = [];
  for (const rec of state.recipesStore.values()) {
    if (Array.isArray(rec.components) && rec.components.some(c => c && c.type === 'sub_recipe' && c.id === cleanId)) {
      refRecipes.push(rec.dish_name);
    }
  }
  const referencedBy = { recipes: refRecipes };
  if (refRecipes.length > 0 && !force) {
    return {
      status: 409,
      data: {
        success: false,
        error: `Morning prep is used in Dish Recipes: ${refRecipes.join(', ')}. Confirm force delete to remove it.`,
        referencedBy
      }
    };
  }
  state.subRecipesStore.delete(cleanId);
  if (force && refRecipes.length > 0) {
    for (const rec of state.recipesStore.values()) {
      if (Array.isArray(rec.components)) {
        rec.components = rec.components.filter(c => !c || c.type !== 'sub_recipe' || c.id !== cleanId);
      }
    }
  }
  return { status: 200, data: { success: true, deletedId: cleanId, referencedBy } };
}

export function deleteDishRecipe(recipeIdOrMenuId, storeCode = 'DEFAULT') {
  const cleanId = String(recipeIdOrMenuId || '').trim();
  if (!isValidEntityId(cleanId)) {
    return { status: 400, data: { success: false, error: 'Invalid recipe ID' } };
  }
  const state = getTenantState(storeCode);
  let targetKey = null;
  if (state.recipesStore.has(cleanId)) {
    targetKey = cleanId;
  } else {
    for (const [k, rec] of state.recipesStore.entries()) {
      if (String(rec.menu_item_id || '') === cleanId || String(rec.id || '') === cleanId) {
        targetKey = k;
        break;
      }
    }
  }
  if (!targetKey) {
    return { status: 404, data: { success: false, error: `Dish recipe ${cleanId} not found` } };
  }
  state.recipesStore.delete(targetKey);
  return {
    status: 200,
    data: {
      success: true,
      deletedId: targetKey,
      has_recipes: state.recipesStore.size > 0
    }
  };
}

export function getInventorySnapshot(storeCode = 'DEFAULT', { sinceVersion = 0 } = {}) {
  const state = getTenantState(storeCode);
  const culinary_version = Number(state.culinaryVersion || 0);
  const has_recipes = state.recipesStore.size > 0;
  const has_culinary_data = Boolean(
    state.rawMaterialsStore.size || state.subRecipesStore.size || state.recipesStore.size
  );
  const cleanSince = Number(sinceVersion);
  if (Number.isFinite(cleanSince) && cleanSince > 0 && culinary_version > 0 && cleanSince === culinary_version) {
    return {
      success: true,
      not_modified: true,
      culinary_version,
      has_recipes,
      has_culinary_data
    };
  }
  const materials = getRawMaterials(storeCode);
  const sub_recipes = getSubRecipes(storeCode);
  const recipes = getDishRecipes(storeCode);
  const costing = calculateDishCosting(storeCode);
  const transfers = getTransfers(storeCode);
  const purchase_orders = getPurchaseOrders(storeCode);
  const forecast = getPredictiveForecast(storeCode);
  const wastage = getWastageHistory(storeCode);
  return {
    success: true,
    not_modified: false,
    culinary_version,
    materials,
    sub_recipes,
    recipes,
    costing,
    transfers,
    purchase_orders,
    forecast,
    wastage,
    has_recipes,
    has_culinary_data
  };
}

/**
 * Morning Bulk Batch Production:
 * Cooks input batch quantity (e.g. 20L Makhani Gravy).
 * Deducts proportional raw ingredients from raw_materials and increments sub-recipe stock.
 */
export function produceMorningBatch(subRecipeId, produceQuantity, storeCode = 'DEFAULT') {
  if (!isValidEntityId(String(subRecipeId || ''))) {
    return { status: 400, data: { success: false, error: 'Invalid sub-recipe ID' } };
  }
  const state = getTenantState(storeCode);
  const sub = state.subRecipesStore.get(subRecipeId);
  if (!sub) {
    return { status: 404, data: { success: false, error: `Sub-recipe ${subRecipeId} not found` } };
  }

  const targetQty = parseFloat(produceQuantity);
  if (isNaN(targetQty) || targetQty <= 0) {
    return { status: 400, data: { success: false, error: 'Production quantity must be greater than zero' } };
  }

  const ratio = targetQty / (sub.yield_quantity || 1.0);

  // 1. Stock sufficiency check for all bulk ingredients
  const shortages = [];
  const requiredDeductions = [];

  for (const ing of sub.ingredients) {
    const rm = state.rawMaterialsStore.get(ing.material_id);
    const needed = Math.round(ing.quantity * ratio * 1000) / 1000;
    if (!rm || rm.current_stock < needed) {
      shortages.push({
        material_id: ing.material_id,
        name: rm ? rm.name : ing.material_id,
        required: needed,
        available: rm ? rm.current_stock : 0,
        unit: ing.unit
      });
    }
    requiredDeductions.push({ rm, needed, unitCost: rm ? rm.cost_per_unit : 0 });
  }

  if (shortages.length > 0) {
    return {
      status: 400,
      data: {
        success: false,
        error: `Insufficient raw materials for ${targetQty} ${sub.yield_unit} of ${sub.name}`,
        shortages
      }
    };
  }

  // 2. Perform bulk raw ingredient deductions
  let totalRawCost = 0;
  for (const deduction of requiredDeductions) {
    deduction.rm.current_stock = Math.max(0, Math.round((deduction.rm.current_stock - deduction.needed) * 1000) / 1000);
    totalRawCost += (deduction.needed * deduction.unitCost);
  }

  // 3. Increment semi-finished sub-recipe stock
  sub.current_stock = Math.round((sub.current_stock + targetQty) * 100) / 100;
  const unitProductionCost = targetQty > 0 ? (totalRawCost / targetQty) : 0;

  const batchLog = {
    batch_id: 'BATCH-' + Date.now().toString().slice(-6),
    sub_recipe_id: sub.id,
    sub_recipe_name: sub.name,
    produced_quantity: targetQty,
    unit: sub.yield_unit,
    total_raw_cost: Math.round(totalRawCost * 100) / 100,
    unit_production_cost: Math.round(unitProductionCost * 100) / 100,
    timestamp: new Date().toISOString(),
    deductions: requiredDeductions.map(d => ({ name: d.rm.name, deducted: d.needed, unit: d.rm.consumption_unit }))
  };

  state.batchHistory.unshift(batchLog);

  return {
    status: 200,
    data: {
      success: true,
      message: `Successfully produced ${targetQty} ${sub.yield_unit} of ${sub.name}`,
      batch: batchLog,
      produced: targetQty,
      produced_quantity: targetQty,
      updated_stock: sub.current_stock,
      unit_production_cost: batchLog.unit_production_cost
    }
  };
}

// ==========================================
// 4. LIVE ORDER DEDUCTION & LIQUID TELEMETRY MATRIX
// ==========================================

export const MATCHED_RAW_MATERIALS_IDS = [
  'RM-OIL',
  'RM-MAIDA',
  'RM-POTATO',
  'RM-MILK',
  'RM-TEA-LEAVES',
  'RM-SUGAR',
  'RM-POULTRY',
  'RM-ONION-SPICES',
  'RM-COLA',
  'RM-CHAAT-MASALA'
];

function syncStockAliases(state, id, newStock) {
  if (id === 'RM-POULTRY') {
    const chk = state.rawMaterialsStore.get('RM-CHICKEN');
    if (chk) chk.current_stock = newStock;
  } else if (id === 'RM-CHICKEN') {
    const p = state.rawMaterialsStore.get('RM-POULTRY');
    if (p) p.current_stock = newStock;
  } else if (id === 'RM-ONION-SPICES') {
    const o = state.rawMaterialsStore.get('RM-ONION');
    if (o) o.current_stock = newStock;
  } else if (id === 'RM-ONION') {
    const os = state.rawMaterialsStore.get('RM-ONION-SPICES');
    if (os) os.current_stock = newStock;
  } else if (id === 'SUB-GRAVY-BASE') {
    const b = state.subRecipesStore.get('SUB-BROWN-01');
    if (b) b.current_stock = newStock;
  } else if (id === 'SUB-BROWN-01') {
    const g = state.subRecipesStore.get('SUB-GRAVY-BASE');
    if (g) g.current_stock = newStock;
  }
}

export function getDishRecipes(storeCode = 'DEFAULT') {
  const state = getTenantState(storeCode);
  return Array.from(state.recipesStore.values());
}
export const getRecipes = getDishRecipes;

/**
 * Deducts inventory upon live POS dish orders with per-tenant orderId idempotency.
 */
export function deductOrderInventory(order, storeCode = 'DEFAULT') {
  if (!order || typeof order !== 'object' || Array.isArray(order)) {
    return { status: 400, data: { success: false, error: 'Order is required' } };
  }

  const state = getTenantState(storeCode);
  const rawOrderId = order.id !== undefined ? order.id : order.orderId;
  const orderKey = (typeof rawOrderId === 'string' || typeof rawOrderId === 'number')
    ? String(rawOrderId).trim().slice(0, 80)
    : '';

  if (orderKey && state.processedOrderIds.has(orderKey)) {
    return {
      status: 200,
      data: {
        success: true,
        deduplicated: true,
        message: 'Order inventory deduction already processed',
        deductions: []
      }
    };
  }

  const items = Array.isArray(order.rawItems)
    ? order.rawItems
    : (Array.isArray(order.items) ? order.items : []);
  if (items.length > 200) {
    return { status: 400, data: { success: false, error: 'Order exceeds maximum 200 items per deduction' } };
  }

  const isDefaultDemoStore = normalizeTenantInventoryKey(storeCode) === 'DEFAULT';
  const allRecipes = Array.from(state.recipesStore.values());
  const hasRecipes = allRecipes.length > 0;

  if (items.length === 0) {
    return {
      status: 200,
      data: { success: true, skipped: true, has_recipes: hasRecipes, message: 'No items to deduct', deductions: [] }
    };
  }

  // Zero-Load Guarantee: Real shops without any configured Dish Recipes skip deduction with 0 Firestore writes
  if (!isDefaultDemoStore && !hasRecipes) {
    return {
      status: 200,
      data: {
        success: true,
        skipped: true,
        has_recipes: false,
        message: 'No dish recipes configured for this shop — skipping culinary deduction',
        deductions: []
      }
    };
  }

  const deductions = [];

  items.forEach(cartItem => {
    if (!cartItem || typeof cartItem !== 'object' || Array.isArray(cartItem)) return;
    const dishName = typeof cartItem.name === 'string' ? cartItem.name.toLowerCase().trim().slice(0, 120) : '';
    const itemId = (typeof cartItem.id === 'string' || typeof cartItem.id === 'number') ? String(cartItem.id).trim().slice(0, 80) : null;
    const rawQty = cartItem.qty !== undefined ? cartItem.qty : (cartItem.quantity !== undefined ? cartItem.quantity : 1);
    const qty = typeof rawQty === 'boolean' ? NaN : Number(rawQty);
    if (!Number.isFinite(qty) || qty <= 0 || qty > 10000) return;

    // 0. Match by menu_item_id or custom ID if available
    let recipe = null;
    if (itemId) {
      recipe = allRecipes.find(r => String(r.menu_item_id) === itemId || String(r.id) === itemId);
    }

    // 1. Exact match in recipe store
    if (!recipe && dishName) {
      recipe = allRecipes.find(r => String(r.dish_name || '').toLowerCase().trim() === dishName);
    }

    // 2. Substring / alias matching ONLY for Demo DEFAULT store (real shops strictly deduct ONLY mapped dish recipes)
    if (!recipe && isDefaultDemoStore && dishName) {
      recipe = allRecipes.find(r => {
        const target = String(r.dish_name || '').toLowerCase();
        return target && (dishName.includes(target) || target.includes(dishName));
      });
    }

    if (!recipe && isDefaultDemoStore && dishName) {
      const aliasMap = [
        { matches: ['samosa', 'hot samosa', 'singara', 'crispy samosa'], id: 'REC-SAMOSA' },
        { matches: ['masala chai', 'chai', 'tea', 'kadak chai', 'hot chai', 'special tea', 'masala tea'], id: 'REC-TEA' },
        { matches: ['chicken curry', 'curry chicken', 'murgh curry'], id: 'REC-CHICKEN-CURRY' },
        { matches: ['masala coke', 'coke', 'cola', 'masala cola', 'spiced coke'], id: 'REC-MASALA-COKE' },
        { matches: ['makhani', 'butter masala', 'butter paneer', 'paneer makhani', 'shahi paneer'], id: 'REC-PBM' },
        { matches: ['butter chicken', 'murgh makhani', 'chicken makhani'], id: 'REC-BC' },
        { matches: ['dal makhani', 'makhani dal', 'black dal'], id: 'REC-DM' },
        { matches: ['kadhai paneer', 'karahi paneer', 'kadai paneer'], id: 'REC-KP' },
        { matches: ['biryani', 'dum biryani', 'chicken biryani', 'yakhni'], id: 'REC-BIRYANI' },
        { matches: ['patiala', 'large peg', 'whisky 60', 'scotch 60'], id: 'REC-PATIALA-PEG' },
        { matches: ['single peg', 'small peg', 'whisky 30', 'scotch 30', 'whisky', 'scotch'], id: 'REC-SINGLE-PEG' },
        { matches: ['rum 60', 'dark rum', 'rum double', 'rum peg', 'rum'], id: 'REC-RUM-60' },
        { matches: ['pitcher', 'beer pitcher', 'craft beer pitcher'], id: 'REC-BEER-PITCHER' },
        { matches: ['beer mug', 'craft beer mug', 'draught mug', 'draft mug', 'craft beer', 'draught beer', 'draft beer', 'beer'], id: 'REC-BEER-MUG' },
        { matches: ['ipa', 'hazy ipa', 'ipa glass'], id: 'REC-IPA-GLASS' },
        { matches: ['cold coffee', 'iced coffee', 'frappe'], id: 'REC-COLD-COFFEE' },
        { matches: ['paneer roll', 'kathi roll', 'paneer wrap'], id: 'REC-PANEER-ROLL' }
      ];

      for (const alias of aliasMap) {
        if (alias.matches.some(m => dishName.includes(m))) {
          recipe = state.recipesStore.get(alias.id);
          if (recipe) break;
        }
      }
    }

    if (recipe && Array.isArray(recipe.components)) {
      const yieldDivisor = Math.max(1, Number(recipe.yield_quantity || 1));
      recipe.components.forEach(comp => {
        const compPerPortion = (Number(comp.exact_quantity ?? comp.quantity ?? 0) || 0) / yieldDivisor;
        if (compPerPortion <= 0) return;
        if (comp.type === 'sub_recipe') {
          let sub = state.subRecipesStore.get(comp.id);
          if (!sub && comp.id === 'SUB-GRAVY-BASE') sub = state.subRecipesStore.get('SUB-BROWN-01');
          const totalDeduct = Math.round(compPerPortion * qty * 1000) / 1000;
          if (sub) {
            sub.current_stock = Math.max(0, Math.round((sub.current_stock - totalDeduct) * 1000) / 1000);
            syncStockAliases(state, sub.id, sub.current_stock);
            deductions.push({
              dish: recipe.dish_name,
              component_type: 'sub_recipe',
              name: sub.name,
              deducted: totalDeduct,
              remaining_stock: sub.current_stock,
              unit: comp.unit || sub.yield_unit
            });
          }
        } else if (comp.type === 'spirit') {
          const rm = state.rawMaterialsStore.get(comp.id);
          const totalMl = Math.round(compPerPortion * qty);
          if (rm) {
            rm.current_stock = Math.max(0, Math.round(rm.current_stock - totalMl));
            deductions.push({
              dish: recipe.dish_name,
              component_type: 'spirit',
              name: rm.name,
              exact_ml_deducted: totalMl,
              remaining_ml: rm.current_stock,
              unit: 'ml'
            });
          }
        } else if (comp.type === 'draught_beer') {
          const rm = state.rawMaterialsStore.get(comp.id);
          const frothPct = typeof comp.froth_buffer_pct === 'number' ? comp.froth_buffer_pct : 6.0;
          const servedVolume = compPerPortion * qty;
          const bufferMl = servedVolume * (frothPct / 100.0);
          const totalDeductedMl = Math.round(servedVolume + bufferMl);

          if (rm) {
            rm.current_stock = Math.max(0, Math.round(rm.current_stock - totalDeductedMl));
            deductions.push({
              dish: recipe.dish_name,
              component_type: 'draught_beer',
              name: rm.name,
              served_ml: servedVolume,
              froth_buffer_pct: frothPct,
              buffer_ml: Math.round(bufferMl),
              total_ml_deducted: totalDeductedMl,
              remaining_keg_ml: rm.current_stock,
              unit: 'ml'
            });
          }
        } else {
          let rm = state.rawMaterialsStore.get(comp.id);
          if (!rm && comp.id === 'RM-POULTRY') rm = state.rawMaterialsStore.get('RM-CHICKEN');
          if (!rm && comp.id === 'RM-ONION-SPICES') rm = state.rawMaterialsStore.get('RM-ONION');
          const totalDeduct = Math.round(compPerPortion * qty * 1000) / 1000;
          if (rm) {
            rm.current_stock = Math.max(0, Math.round((rm.current_stock - totalDeduct) * 1000) / 1000);
            syncStockAliases(state, rm.id, rm.current_stock);
            deductions.push({
              dish: recipe.dish_name,
              component_type: 'raw',
              name: rm.name,
              deducted: totalDeduct,
              remaining_stock: rm.current_stock,
              unit: comp.unit || rm.consumption_unit || rm.unit
            });
          }
        }
      });
    } else if (isDefaultDemoStore) {
      if (dishName.includes('samosa')) {
        const rmMaida = state.rawMaterialsStore.get('RM-MAIDA');
        const rmPotato = state.rawMaterialsStore.get('RM-POTATO');
        const rmOil = state.rawMaterialsStore.get('RM-OIL');
        if (rmMaida) {
          const d = Math.round(0.04 * qty * 1000) / 1000;
          rmMaida.current_stock = Math.max(0, Math.round((rmMaida.current_stock - d) * 1000) / 1000);
          deductions.push({ dish: cartItem.name, component_type: 'raw', name: rmMaida.name, deducted: d, remaining_stock: rmMaida.current_stock, unit: rmMaida.consumption_unit });
        }
        if (rmPotato) {
          const d = Math.round(0.05 * qty * 1000) / 1000;
          rmPotato.current_stock = Math.max(0, Math.round((rmPotato.current_stock - d) * 1000) / 1000);
          deductions.push({ dish: cartItem.name, component_type: 'raw', name: rmPotato.name, deducted: d, remaining_stock: rmPotato.current_stock, unit: rmPotato.consumption_unit });
        }
        if (rmOil) {
          const d = Math.round(0.015 * qty * 1000) / 1000;
          rmOil.current_stock = Math.max(0, Math.round((rmOil.current_stock - d) * 1000) / 1000);
          deductions.push({ dish: cartItem.name, component_type: 'raw', name: rmOil.name, deducted: d, remaining_stock: rmOil.current_stock, unit: rmOil.consumption_unit });
        }
      } else if (dishName.includes('tea') || dishName.includes('chai')) {
        const rmMilk = state.rawMaterialsStore.get('RM-MILK');
        const rmTea = state.rawMaterialsStore.get('RM-TEA-LEAVES');
        const rmSugar = state.rawMaterialsStore.get('RM-SUGAR');
        if (rmMilk) {
          const d = Math.round(0.08 * qty * 1000) / 1000;
          rmMilk.current_stock = Math.max(0, Math.round((rmMilk.current_stock - d) * 1000) / 1000);
          deductions.push({ dish: cartItem.name, component_type: 'raw', name: rmMilk.name, deducted: d, remaining_stock: rmMilk.current_stock, unit: rmMilk.consumption_unit });
        }
        if (rmTea) {
          const d = Math.round(0.005 * qty * 1000) / 1000;
          rmTea.current_stock = Math.max(0, Math.round((rmTea.current_stock - d) * 1000) / 1000);
          deductions.push({ dish: cartItem.name, component_type: 'raw', name: rmTea.name, deducted: d, remaining_stock: rmTea.current_stock, unit: rmTea.consumption_unit });
        }
        if (rmSugar) {
          const d = Math.round(0.008 * qty * 1000) / 1000;
          rmSugar.current_stock = Math.max(0, Math.round((rmSugar.current_stock - d) * 1000) / 1000);
          deductions.push({ dish: cartItem.name, component_type: 'raw', name: rmSugar.name, deducted: d, remaining_stock: rmSugar.current_stock, unit: rmSugar.consumption_unit });
        }
      } else if (dishName.includes('chicken') || dishName.includes('curry')) {
        let rmChk = state.rawMaterialsStore.get('RM-POULTRY') || state.rawMaterialsStore.get('RM-CHICKEN');
        let rmOnion = state.rawMaterialsStore.get('RM-ONION-SPICES') || state.rawMaterialsStore.get('RM-ONION');
        let subGravy = state.subRecipesStore.get('SUB-GRAVY-BASE') || state.subRecipesStore.get('SUB-BROWN-01');
        if (rmChk) {
          const d = Math.round(0.18 * qty * 1000) / 1000;
          rmChk.current_stock = Math.max(0, Math.round((rmChk.current_stock - d) * 1000) / 1000);
          syncStockAliases(state, rmChk.id, rmChk.current_stock);
          deductions.push({ dish: cartItem.name, component_type: 'raw', name: rmChk.name, deducted: d, remaining_stock: rmChk.current_stock, unit: rmChk.consumption_unit });
        }
        if (rmOnion) {
          const d = Math.round(0.05 * qty * 1000) / 1000;
          rmOnion.current_stock = Math.max(0, Math.round((rmOnion.current_stock - d) * 1000) / 1000);
          syncStockAliases(state, rmOnion.id, rmOnion.current_stock);
          deductions.push({ dish: cartItem.name, component_type: 'raw', name: rmOnion.name, deducted: d, remaining_stock: rmOnion.current_stock, unit: rmOnion.consumption_unit });
        }
        if (subGravy) {
          const d = Math.round(0.15 * qty * 1000) / 1000;
          subGravy.current_stock = Math.max(0, Math.round((subGravy.current_stock - d) * 1000) / 1000);
          syncStockAliases(state, subGravy.id, subGravy.current_stock);
          deductions.push({ dish: cartItem.name, component_type: 'sub_recipe', name: subGravy.name, deducted: d, remaining_stock: subGravy.current_stock, unit: subGravy.yield_unit });
        }
      } else if (dishName.includes('coke') || dishName.includes('cola')) {
        const rmCola = state.rawMaterialsStore.get('RM-COLA');
        const rmChaat = state.rawMaterialsStore.get('RM-CHAAT-MASALA');
        if (rmCola) {
          const d = 1.0 * qty;
          rmCola.current_stock = Math.max(0, Math.round((rmCola.current_stock - d) * 100) / 100);
          deductions.push({ dish: cartItem.name, component_type: 'raw', name: rmCola.name, deducted: d, remaining_stock: rmCola.current_stock, unit: rmCola.consumption_unit });
        }
        if (rmChaat) {
          const d = Math.round(0.005 * qty * 1000) / 1000;
          rmChaat.current_stock = Math.max(0, Math.round((rmChaat.current_stock - d) * 1000) / 1000);
          deductions.push({ dish: cartItem.name, component_type: 'raw', name: rmChaat.name, deducted: d, remaining_stock: rmChaat.current_stock, unit: rmChaat.consumption_unit });
        }
      } else if (dishName.includes('coffee')) {
        const rmBeans = state.rawMaterialsStore.get('RM-COFFEE-BEANS');
        const rmMilk = state.rawMaterialsStore.get('RM-MILK');
        if (rmBeans) {
          const d = Math.round(0.02 * qty * 1000) / 1000;
          rmBeans.current_stock = Math.max(0, Math.round((rmBeans.current_stock - d) * 1000) / 1000);
          deductions.push({ dish: cartItem.name, component_type: 'raw', name: rmBeans.name, deducted: d, remaining_stock: rmBeans.current_stock, unit: rmBeans.consumption_unit });
        }
        if (rmMilk) {
          const d = Math.round(0.22 * qty * 1000) / 1000;
          rmMilk.current_stock = Math.max(0, Math.round((rmMilk.current_stock - d) * 1000) / 1000);
          deductions.push({ dish: cartItem.name, component_type: 'raw', name: rmMilk.name, deducted: d, remaining_stock: rmMilk.current_stock, unit: rmMilk.consumption_unit });
        }
      } else if (dishName.includes('paneer')) {
        const rmPan = state.rawMaterialsStore.get('RM-PANEER');
        if (rmPan) {
          const d = Math.round(0.15 * qty * 1000) / 1000;
          rmPan.current_stock = Math.max(0, Math.round((rmPan.current_stock - d) * 1000) / 1000);
          deductions.push({ dish: cartItem.name, component_type: 'raw', name: rmPan.name, deducted: d, remaining_stock: rmPan.current_stock, unit: rmPan.consumption_unit });
        }
      }
    }
  });

  // Zero-Load Guarantee: If no items in this order matched a mapped dish recipe, skip Firestore write!
  if (!isDefaultDemoStore && deductions.length === 0) {
    return {
      status: 200,
      data: {
        success: true,
        skipped: true,
        has_recipes: hasRecipes,
        message: 'No mapped recipe items in this order — zero database write',
        deductions: []
      }
    };
  }

  if (orderKey) {
    state.processedOrderIds.add(orderKey);
    while (state.processedOrderIds.size > MAX_PROCESSED_ORDER_IDS) {
      const oldest = state.processedOrderIds.values().next().value;
      if (oldest === undefined) break;
      state.processedOrderIds.delete(oldest);
    }
  }

  const record = {
    order_id: orderKey || 'ORD-' + Date.now().toString().slice(-6),
    channel: typeof order.orderType === 'string' ? _sanitizeInventoryText(order.orderType, 32) || 'Dine-in' : 'Dine-in',
    timestamp: new Date().toISOString(),
    deductions
  };
  state.deductionHistory.unshift(record);
  if (state.deductionHistory.length > MAX_CULINARY_HISTORY_ENTRIES) {
    state.deductionHistory.length = MAX_CULINARY_HISTORY_ENTRIES;
  }

  return { status: 200, data: { success: true, skipped: false, has_recipes: hasRecipes, record } };
}

/**
 * Batched POS offline deduction flush: processes up to 50 queued orders in a single
 * Netlify invocation and a single Firestore write (or 0 writes if all skipped/deduplicated).
 */
export function deductOrdersBatch(ordersInput, storeCode = 'DEFAULT') {
  const list = Array.isArray(ordersInput) ? ordersInput : (Array.isArray(ordersInput?.orders) ? ordersInput.orders : null);
  if (!list) {
    return { status: 400, data: { success: false, error: 'orders array is required' } };
  }
  if (list.length === 0) {
    const state = getTenantState(storeCode);
    return {
      status: 200,
      data: {
        success: true,
        skipped: true,
        processed: 0,
        skipped_count: 0,
        deduplicated_count: 0,
        has_recipes: state.recipesStore.size > 0,
        records: []
      }
    };
  }
  if (list.length > 50) {
    return { status: 400, data: { success: false, error: 'Maximum 50 orders per batch flush' } };
  }
  let totalBatchItems = 0;
  for (const ord of list) {
    if (ord && typeof ord === 'object' && !Array.isArray(ord)) {
      const ordItems = Array.isArray(ord.rawItems) ? ord.rawItems : (Array.isArray(ord.items) ? ord.items : []);
      if (ordItems.length > 200) {
        return { status: 400, data: { success: false, error: 'An order in batch exceeds 200 items limit' } };
      }
      totalBatchItems += ordItems.length;
      if (totalBatchItems > 1000) {
        return { status: 400, data: { success: false, error: 'Batch exceeds maximum 1000 total items' } };
      }
    }
  }

  let processed = 0;
  let skipped_count = 0;
  let deduplicated_count = 0;
  const records = [];

  for (const ord of list) {
    if (!ord || typeof ord !== 'object' || Array.isArray(ord)) {
      skipped_count++;
      continue;
    }
    const res = deductOrderInventory(ord, storeCode);
    if (res.status !== 200) {
      skipped_count++;
      continue;
    }
    if (res.data?.deduplicated) {
      deduplicated_count++;
    } else if (res.data?.skipped) {
      skipped_count++;
    } else {
      processed++;
      if (res.data?.record) records.push(res.data.record);
    }
  }

  const state = getTenantState(storeCode);
  return {
    status: 200,
    data: {
      success: true,
      skipped: processed === 0,
      processed,
      skipped_count,
      deduplicated_count,
      has_recipes: state.recipesStore.size > 0,
      records
    }
  };
}

/**
 * Idempotent net inventory adjustment when an Admin/Manager edits a settled bill.
 * Positive deltaQty = added/increased item (deduct stock, clamped at 0).
 * Negative deltaQty = reduced/removed item (restore stock).
 * Zero-load guarantee: skips with 0 Firestore writes if shop has 0 recipes or no delta matches a recipe.
 */
export function adjustOrderInventoryDelta(deltaPayload, storeCode = 'DEFAULT') {
  if (!deltaPayload || typeof deltaPayload !== 'object' || Array.isArray(deltaPayload)) {
    return { status: 400, data: { success: false, error: 'Invalid delta adjustment payload' } };
  }
  const rawOrderId = deltaPayload.orderId ?? deltaPayload.id;
  const orderId = (typeof rawOrderId === 'string' || typeof rawOrderId === 'number')
    ? String(rawOrderId).trim().slice(0, 80)
    : '';
  const editVersion = Number(deltaPayload.editVersion);
  const deltas = Array.isArray(deltaPayload.deltas) ? deltaPayload.deltas : null;

  if (!orderId) {
    return { status: 400, data: { success: false, error: 'orderId is required' } };
  }
  if (!Number.isInteger(editVersion) || editVersion < 1 || editVersion > 1000000) {
    return { status: 400, data: { success: false, error: 'Valid positive integer editVersion is required' } };
  }
  if (!deltas) {
    return { status: 400, data: { success: false, error: 'deltas array is required' } };
  }
  if (deltas.length > 200) {
    return { status: 400, data: { success: false, error: 'Maximum 200 delta entries per bill edit' } };
  }

  const state = getTenantState(storeCode);
  if (!state.orderEditVersions) state.orderEditVersions = new Map();
  const lastSeenVersion = Number(state.orderEditVersions.get(orderId) || 0);
  const idempKey = `EDIT:${orderId}:v${editVersion}`;
  if (editVersion <= lastSeenVersion || state.processedOrderIds.has(idempKey)) {
    return {
      status: 200,
      data: {
        success: true,
        deduplicated: true,
        skipped: true,
        has_recipes: state.recipesStore.size > 0,
        message: 'Bill edit inventory delta already applied or superseded',
        adjustments: []
      }
    };
  }

  const isDefaultDemoStore = normalizeTenantInventoryKey(storeCode) === 'DEFAULT';
  const allRecipes = Array.from(state.recipesStore.values());
  const hasRecipes = allRecipes.length > 0;

  if (deltas.length === 0 || (!isDefaultDemoStore && !hasRecipes)) {
    return {
      status: 200,
      data: {
        success: true,
        skipped: true,
        has_recipes: hasRecipes,
        message: hasRecipes ? 'No item deltas to apply' : 'No dish recipes configured — zero database write',
        adjustments: []
      }
    };
  }

  // Step 1: Validate every delta entry & coalesce net deltaQty by resolved recipe.id (prevents 200x duplicate amplification & clamping drift)
  const netDeltaByRecipeId = new Map();
  const recipeById = new Map();
  for (const entry of deltas) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return { status: 400, data: { success: false, error: 'Each delta entry must be an object' } };
    }
    const rawDelta = entry.deltaQty ?? entry.delta;
    const deltaQty = typeof rawDelta === 'boolean' ? NaN : Number(rawDelta);
    if (!Number.isFinite(deltaQty) || Math.abs(deltaQty) > 10000) {
      return { status: 400, data: { success: false, error: 'deltaQty must be a finite number within [-10000, 10000]' } };
    }
    if (deltaQty === 0) continue;

    const itemId = (typeof entry.id === 'string' || typeof entry.id === 'number')
      ? String(entry.id).trim().slice(0, 80)
      : '';
    // Custom ad-hoc bill items never match culinary recipes by name
    if (entry.isCustom === true || itemId.startsWith('CUSTOM-')) continue;
    const dishName = typeof entry.name === 'string' ? entry.name.toLowerCase().trim().slice(0, 120) : '';

    let recipe = null;
    if (itemId) {
      recipe = allRecipes.find(r => String(r.menu_item_id ?? '') === itemId || String(r.id ?? '') === itemId);
    }
    if (!recipe && dishName) {
      recipe = allRecipes.find(r => String(r.dish_name || '').toLowerCase().trim() === dishName);
    }
    if (!recipe || !Array.isArray(recipe.components) || recipe.components.length === 0) continue;

    const prevNet = netDeltaByRecipeId.get(recipe.id) || 0;
    const nextNet = prevNet + deltaQty;
    if (Math.abs(nextNet) > 10000) {
      return { status: 400, data: { success: false, error: 'Coalesced recipe delta exceeds [-10000, 10000] bound' } };
    }
    netDeltaByRecipeId.set(recipe.id, nextNet);
    recipeById.set(recipe.id, recipe);
  }

  // Step 2: Aggregate net component adjustments across all recipes BEFORE clamping at 0 (fixes partial-stock swap distortion)
  const netRawChanges = new Map();
  const netSubChanges = new Map();
  for (const [recId, netQty] of netDeltaByRecipeId.entries()) {
    if (!netQty) continue;
    const recipe = recipeById.get(recId);
    const yieldDivisor = Math.max(1, Number(recipe.yield_quantity || 1));
    for (const comp of recipe.components) {
      const compPerPortion = (Number(comp.exact_quantity ?? comp.quantity ?? 0) || 0) / yieldDivisor;
      if (compPerPortion <= 0) continue;

      if (comp.type === 'sub_recipe') {
        let sub = state.subRecipesStore.get(comp.id);
        if (!sub && comp.id === 'SUB-GRAVY-BASE') sub = state.subRecipesStore.get('SUB-BROWN-01');
        if (!sub) continue;
        const amt = compPerPortion * netQty;
        const cur = netSubChanges.get(sub.id) || { sub, deltaAmt: 0, dish: recipe.dish_name, unit: comp.unit || sub.yield_unit };
        cur.deltaAmt += amt;
        netSubChanges.set(sub.id, cur);
      } else if (comp.type === 'spirit' || comp.type === 'draught_beer') {
        const rm = state.rawMaterialsStore.get(comp.id);
        if (!rm) continue;
        const frothFactor = comp.type === 'draught_beer'
          ? (1 + ((typeof comp.froth_buffer_pct === 'number' ? comp.froth_buffer_pct : 6.0) / 100.0))
          : 1;
        const amt = compPerPortion * frothFactor * netQty;
        const cur = netRawChanges.get(rm.id) || { rm, deltaAmt: 0, dish: recipe.dish_name, component_type: comp.type, unit: 'ml', isMl: true };
        cur.deltaAmt += amt;
        netRawChanges.set(rm.id, cur);
      } else {
        let rm = state.rawMaterialsStore.get(comp.id);
        if (!rm && comp.id === 'RM-POULTRY') rm = state.rawMaterialsStore.get('RM-CHICKEN');
        if (!rm && comp.id === 'RM-ONION-SPICES') rm = state.rawMaterialsStore.get('RM-ONION');
        if (!rm) continue;
        const amt = compPerPortion * netQty;
        const cur = netRawChanges.get(rm.id) || { rm, deltaAmt: 0, dish: recipe.dish_name, component_type: 'raw', unit: comp.unit || rm.consumption_unit, isMl: false };
        cur.deltaAmt += amt;
        netRawChanges.set(rm.id, cur);
      }
    }
  }

  const adjustments = [];
  for (const { sub, deltaAmt, dish, unit } of netSubChanges.values()) {
    const rounded = Math.round(deltaAmt * 1000) / 1000;
    if (rounded === 0) continue;
    sub.current_stock = Math.max(0, Math.round((Number(sub.current_stock || 0) - rounded) * 1000) / 1000);
    syncStockAliases(state, sub.id, sub.current_stock);
    adjustments.push({
      dish,
      component_type: 'sub_recipe',
      name: sub.name,
      delta_applied: -rounded,
      remaining_stock: sub.current_stock,
      unit
    });
  }
  for (const { rm, deltaAmt, dish, component_type, unit, isMl } of netRawChanges.values()) {
    const rounded = isMl ? Math.round(deltaAmt) : (Math.round(deltaAmt * 1000) / 1000);
    if (rounded === 0) continue;
    rm.current_stock = isMl
      ? Math.max(0, Math.round(Number(rm.current_stock || 0) - rounded))
      : Math.max(0, Math.round((Number(rm.current_stock || 0) - rounded) * 1000) / 1000);
    if (!isMl) syncStockAliases(state, rm.id, rm.current_stock);
    adjustments.push({
      dish,
      component_type,
      name: rm.name,
      delta_applied: -rounded,
      remaining_stock: rm.current_stock,
      unit
    });
  }

  if (!isDefaultDemoStore && adjustments.length === 0) {
    return {
      status: 200,
      data: {
        success: true,
        skipped: true,
        has_recipes: hasRecipes,
        message: 'No mapped recipe items affected by bill edit — zero database write',
        adjustments: []
      }
    };
  }

  state.orderEditVersions.set(orderId, editVersion);
  while (state.orderEditVersions.size > 500) {
    const oldestOrd = state.orderEditVersions.keys().next().value;
    if (oldestOrd === undefined) break;
    state.orderEditVersions.delete(oldestOrd);
  }
  state.processedOrderIds.add(idempKey);
  while (state.processedOrderIds.size > MAX_PROCESSED_ORDER_IDS) {
    const oldest = state.processedOrderIds.values().next().value;
    if (oldest === undefined) break;
    state.processedOrderIds.delete(oldest);
  }

  const record = {
    order_id: orderId,
    edit_version: editVersion,
    type: 'bill_edit_delta',
    timestamp: new Date().toISOString(),
    adjustments
  };
  state.deductionHistory.unshift(record);
  if (state.deductionHistory.length > MAX_CULINARY_HISTORY_ENTRIES) {
    state.deductionHistory.length = MAX_CULINARY_HISTORY_ENTRIES;
  }

  return {
    status: 200,
    data: {
      success: true,
      skipped: false,
      has_recipes: hasRecipes,
      adjustments,
      record
    }
  };
}

// ==========================================
// 5. LIVE FOOD COSTING & MARGIN ANALYSIS
// ==========================================

export function calculateDishCosting(storeCode = 'DEFAULT') {
  const state = getTenantState(storeCode);
  const subRecipes = getSubRecipes(storeCode);
  const subCostMap = new Map();
  subRecipes.forEach(s => subCostMap.set(s.id, s.unit_production_cost));

  const report = [];

  state.recipesStore.forEach(recipe => {
    let dishCost = 0;
    const itemized = [];

    recipe.components.forEach(comp => {
      let compUnitCost = 0;
      let compTotalCost = 0;

      if (comp.type === 'sub_recipe') {
        compUnitCost = subCostMap.get(comp.id) || 0;
        compTotalCost = comp.exact_quantity * compUnitCost;
      } else if (comp.type === 'spirit') {
        const rm = state.rawMaterialsStore.get(comp.id);
        const perMl = rm ? (rm.cost_per_unit / (rm.conversion_factor || 750)) : 0;
        compUnitCost = perMl;
        compTotalCost = comp.exact_quantity * perMl;
      } else if (comp.type === 'draught_beer') {
        const rm = state.rawMaterialsStore.get(comp.id);
        const frothPct = comp.froth_buffer_pct || 6.0;
        const perMl = rm ? (rm.cost_per_unit / (rm.conversion_factor || 50000)) : 0;
        const totalMl = comp.exact_quantity * (1 + frothPct / 100);
        compUnitCost = perMl;
        compTotalCost = totalMl * perMl;
      } else {
        const rm = state.rawMaterialsStore.get(comp.id);
        compUnitCost = rm ? rm.cost_per_unit : 0;
        compTotalCost = comp.exact_quantity * compUnitCost;
      }

      const roundedCompCost = Math.round(compTotalCost * 100) / 100;
      dishCost += roundedCompCost;
      itemized.push({
        type: comp.type,
        name: comp.name,
        quantity: comp.exact_quantity,
        unit: comp.unit,
        unit_cost: Math.round(compUnitCost * 100) / 100,
        component_cost: roundedCompCost
      });
    });

    const yieldDivisor = Math.max(1, Number(recipe.yield_quantity || 1));
    const roundedCost = Math.round((dishCost / yieldDivisor) * 100) / 100;
    const sellingPrice = recipe.selling_price;
    const grossProfit = Math.round((sellingPrice - roundedCost) * 100) / 100;
    const grossMarginPct = sellingPrice > 0 ? Math.round(((grossProfit / sellingPrice) * 100) * 10) / 10 : 0;

    let marginStatus = 'healthy';
    if (grossMarginPct < 50) {
      marginStatus = 'squeeze_risk';
    } else if (grossMarginPct < 65) {
      marginStatus = 'moderate';
    }

    report.push({
      dish_id: recipe.id,
      dish_name: recipe.dish_name,
      category: recipe.menu_category,
      selling_price: sellingPrice,
      food_cost: roundedCost,
      gross_profit: grossProfit,
      gross_margin_pct: grossMarginPct,
      margin_status: marginStatus,
      components: itemized
    });
  });

  return report;
}

// ==========================================
// 6. CENTRAL KITCHEN & INTER-OUTLET TRANSFERS
// ==========================================

export function getTransfers(storeCode = 'DEFAULT') {
  const state = getTenantState(storeCode);
  return Array.from(state.transfersStore.values());
}

export function createTransfer({ from_outlet, to_outlet, items }, storeCode = 'DEFAULT') {
  if (!from_outlet || !to_outlet || !Array.isArray(items) || items.length === 0) {
    return { status: 400, data: { success: false, error: 'from_outlet, to_outlet and non-empty items array required' } };
  }

  const state = getTenantState(storeCode);
  const transferId = 'TRF-' + Date.now().toString().slice(-6);
  const transferItems = [];
  for (const i of items) {
    if (!i || typeof i !== 'object') {
      return { status: 400, data: { success: false, error: 'Invalid transfer item payload' } };
    }
    if (i.id !== undefined && i.id !== null && String(i.id).trim() !== '' && !isValidEntityId(String(i.id))) {
      return { status: 400, data: { success: false, error: 'Invalid transfer item ID characters' } };
    }
    transferItems.push({
      type: i.type || 'raw',
      id: i.id,
      name: i.name || i.id,
      quantity: parseFloat(i.quantity) || 1,
      unit: i.unit || 'unit'
    });
  }
  const transfer = {
    id: transferId,
    from_outlet,
    to_outlet,
    status: 'Dispatched',
    dispatched_at: new Date().toISOString(),
    items: transferItems
  };

  state.transfersStore.set(transferId, transfer);
  return { status: 200, data: { success: true, transfer } };
}

export function receiveTransfer(transferId, storeCode = 'DEFAULT') {
  if (!isValidEntityId(String(transferId || ''))) {
    return { status: 400, data: { success: false, error: 'Invalid transfer ID' } };
  }
  const state = getTenantState(storeCode);
  const trf = state.transfersStore.get(transferId);
  if (!trf) return { status: 404, data: { success: false, error: 'Transfer not found' } };
  if (trf.status === 'Received') {
    return { status: 400, data: { success: false, error: 'Transfer already marked as Received' } };
  }

  // Increment receiving stock
  trf.items.forEach(item => {
    if (item.type === 'sub_recipe') {
      const sub = state.subRecipesStore.get(item.id);
      if (sub) sub.current_stock += item.quantity;
    } else {
      const rm = state.rawMaterialsStore.get(item.id);
      if (rm) rm.current_stock += item.quantity;
    }
  });

  trf.status = 'Received';
  trf.received_at = new Date().toISOString();

  return { status: 200, data: { success: true, message: 'Transfer received and outlet stock credited', transfer: trf } };
}

// ==========================================
// 7. PURCHASE ORDER (PO) MANAGEMENT
// ==========================================

export function getPurchaseOrders(storeCode = 'DEFAULT') {
  const state = getTenantState(storeCode);
  return Array.from(state.purchaseOrdersStore.values());
}

export function createPurchaseOrder({ id, vendor_name, supplier, items, expected_delivery, notes, status }, storeCode = 'DEFAULT') {
  const resolvedVendor = String(vendor_name || supplier || '').trim();
  if (!resolvedVendor || !Array.isArray(items) || items.length === 0) {
    return { status: 400, data: { success: false, error: 'vendor_name and items required' } };
  }

  const state = getTenantState(storeCode);
  const safeProvidedId = (id && isValidEntityId(String(id))) ? String(id).trim() : '';
  const poNumber = safeProvidedId || ('PO-2026-' + Date.now().toString().slice(-4));
  let subtotal = 0;

  const enrichedItems = [];
  for (const line of items) {
    if (!line || typeof line !== 'object') {
      return { status: 400, data: { success: false, error: 'Invalid purchase order line item' } };
    }
    if (line.material_id !== undefined && line.material_id !== null && String(line.material_id).trim() !== '' && !isValidEntityId(String(line.material_id))) {
      return { status: 400, data: { success: false, error: 'Invalid purchase order material_id characters' } };
    }
    const qty = parseFloat(line.quantity) || 1;
    const rawUnitPrice = parseFloat(line.unit_price);
    const rawLineCost = parseFloat(line.cost);
    const price = !isNaN(rawUnitPrice)
      ? rawUnitPrice
      : (!isNaN(rawLineCost) && qty > 0 ? Math.round((rawLineCost / qty) * 100) / 100 : 0);
    const total = qty * price;
    subtotal += total;

    enrichedItems.push({
      material_id: line.material_id,
      name: line.name || line.material_id,
      quantity: qty,
      unit: line.unit || 'kg',
      unit_price: price,
      line_total: Math.round(total * 100) / 100
    });
  }

  const tax = Math.round(subtotal * 0.05 * 100) / 100; // 5% GST standard estimate
  const total = Math.round((subtotal + tax) * 100) / 100;
  const normalizedStatus = (typeof status === 'string' && ALLOWED_PO_STATUSES.includes(status))
    ? status
    : 'Dispatched';

  const po = {
    id: poNumber,
    po_number: poNumber,
    vendor_name: resolvedVendor,
    supplier: resolvedVendor,
    status: normalizedStatus,
    created_at: new Date().toISOString(),
    expected_delivery: expected_delivery || new Date(Date.now() + 86400000).toISOString().split('T')[0],
    notes: notes || '',
    items: enrichedItems,
    subtotal: Math.round(subtotal * 100) / 100,
    tax,
    total
  };

  state.purchaseOrdersStore.set(poNumber, po);
  return { status: 200, data: { success: true, purchase_order: po } };
}

export function updatePurchaseOrderStatus(poId, newStatus, storeCode = 'DEFAULT') {
  if (!isValidEntityId(String(poId || ''))) {
    return { status: 400, data: { success: false, error: 'Invalid Purchase Order ID' } };
  }
  const state = getTenantState(storeCode);
  const po = state.purchaseOrdersStore.get(poId);
  if (!po) return { status: 404, data: { success: false, error: 'Purchase Order not found' } };

  if (!ALLOWED_PO_STATUSES.includes(newStatus)) {
    return { status: 400, data: { success: false, error: `Invalid status. Must be one of: ${ALLOWED_PO_STATUSES.join(', ')}` } };
  }

  // If transitioned to 'Received', automatically restock items!
  if (newStatus === 'Received' && po.status !== 'Received') {
    po.items.forEach(item => {
      const rm = state.rawMaterialsStore.get(item.material_id);
      if (rm) {
        rm.current_stock = Math.round((rm.current_stock + item.quantity) * 100) / 100;
      }
    });
    po.received_at = new Date().toISOString();
  }

  po.status = newStatus;
  return { status: 200, data: { success: true, message: `PO status updated to ${newStatus}`, purchase_order: po } };
}

// ==========================================
// 8. PREDICTIVE INVENTORY FORECASTING & WASTE
// ==========================================

export function getPredictiveForecast(storeCode = 'DEFAULT') {
  const state = getTenantState(storeCode);
  const materials = Array.from(state.rawMaterialsStore.values());
  const forecast = [];

  materials.forEach(item => {
    const threshold = typeof item.min_threshold === 'number' ? item.min_threshold : (typeof item.minThreshold === 'number' ? item.minThreshold : 10.0);
    const dailyBurnRate = Math.max(0.5, Math.round((threshold * 0.45) * 10) / 10);
    const daysRemaining = dailyBurnRate > 0 ? Math.round((item.current_stock / dailyBurnRate) * 10) / 10 : 99;

    let recommendation = 'Maintain';
    let urgency = 'Normal';
    let suggestedReorderQty = 0;

    if (daysRemaining <= 2) {
      recommendation = 'Upscale Order (+25% buffer for peak rush)';
      urgency = 'CRITICAL';
      suggestedReorderQty = Math.round(dailyBurnRate * 7 * 1.25);
    } else if (daysRemaining <= 4) {
      recommendation = 'Replenish (Standard 5-day cycle)';
      urgency = 'Moderate';
      suggestedReorderQty = Math.round(dailyBurnRate * 5);
    } else if (daysRemaining > 14) {
      recommendation = 'Downscale Order (-20% to avoid spoilage)';
      urgency = 'Overstocked';
      suggestedReorderQty = 0;
    }

    forecast.push({
      material_id: item.id,
      name: item.name,
      category: item.category,
      unit: item.consumption_unit,
      current_stock: item.current_stock,
      daily_burn_rate: `${dailyBurnRate} ${item.consumption_unit}/day`,
      days_of_inventory_left: daysRemaining,
      recommendation,
      urgency,
      suggested_reorder: suggestedReorderQty > 0 ? `${suggestedReorderQty} ${item.purchase_unit}` : 'None'
    });
  });

  return forecast;
}

export function logWastage({ item_id, item_type, quantity, reason, staff }, storeCode = 'DEFAULT') {
  if (item_id !== undefined && item_id !== null && String(item_id).trim() !== '' && !isValidEntityId(String(item_id))) {
    return { status: 400, data: { success: false, error: 'Invalid item_id characters' } };
  }
  const state = getTenantState(storeCode);
  const qty = parseFloat(quantity);
  if (isNaN(qty) || qty <= 0) {
    return { status: 400, data: { success: false, error: 'Valid waste quantity required' } };
  }

  let itemName = item_id;
  let unitCost = 0;
  let unit = 'unit';

  if (item_type === 'sub_recipe') {
    const sub = state.subRecipesStore.get(item_id);
    if (sub) {
      itemName = sub.name;
      unit = sub.yield_unit;
      sub.current_stock = Math.max(0, Math.round((sub.current_stock - qty) * 100) / 100);
      const costing = getSubRecipes(storeCode).find(s => s.id === item_id);
      unitCost = costing ? costing.unit_production_cost : 50;
    }
  } else {
    const rm = state.rawMaterialsStore.get(item_id);
    if (rm) {
      itemName = rm.name;
      unit = rm.consumption_unit;
      rm.current_stock = Math.max(0, Math.round((rm.current_stock - qty) * 100) / 100);
      unitCost = rm.cost_per_unit;
    }
  }

  const lossValue = Math.round(qty * unitCost * 100) / 100;
  const wasteRecord = {
    id: 'WST-' + Date.now().toString().slice(-6),
    item_id,
    item_type: item_type || 'raw',
    item_name: itemName,
    quantity: qty,
    unit,
    loss_value: lossValue,
    reason: reason || 'Spoilage / Prep Trim',
    staff: staff || 'Counter Chef',
    timestamp: new Date().toISOString()
  };

  state.wastageHistory.unshift(wasteRecord);
  return { status: 200, data: { success: true, wastage: wasteRecord } };
}

export function getWastageHistory(storeCode = 'DEFAULT') {
  const state = getTenantState(storeCode);
  const totalLoss = state.wastageHistory.reduce((sum, w) => sum + w.loss_value, 0);
  return {
    total_loss_inr: Math.round(totalLoss * 100) / 100,
    records_count: state.wastageHistory.length,
    history: state.wastageHistory
  };
}

// ==========================================
// 9. SPEED & EFFICIENCY (< 15 MIN QUICK AUDIT)
// ==========================================

export function performStockAudit(auditEntries, storeCode = 'DEFAULT') {
  if (!Array.isArray(auditEntries)) {
    return { status: 400, data: { success: false, error: 'auditEntries must be an array' } };
  }

  const state = getTenantState(storeCode);
  const reconciliations = [];
  let totalDiscrepancyValue = 0;

  auditEntries.forEach(entry => {
    if (!entry || typeof entry !== 'object') return;
    if (!entry.material_id || !isValidEntityId(String(entry.material_id))) return;
    const rm = state.rawMaterialsStore.get(entry.material_id);
    if (rm) {
      const physical = parseFloat(entry.physical_count);
      if (!isNaN(physical)) {
        const variance = Math.round((physical - rm.current_stock) * 100) / 100;
        const discrepancyCost = Math.round(variance * rm.cost_per_unit * 100) / 100;
        totalDiscrepancyValue += discrepancyCost;

        reconciliations.push({
          material_id: rm.id,
          name: rm.name,
          system_stock: rm.current_stock,
          physical_count: physical,
          variance,
          discrepancy_value: discrepancyCost,
          unit: rm.consumption_unit
        });

        // Reconcile system to physical reality
        rm.current_stock = physical;
      }
    }
  });

  return {
    status: 200,
    data: {
      success: true,
      audited_items_count: reconciliations.length,
      total_discrepancy_inr: Math.round(totalDiscrepancyValue * 100) / 100,
      timestamp: new Date().toISOString(),
      reconciliations
    }
  };
}

// ==========================================
// 10. RTR TRACKER: RECIPE CONFIG, AUTO-FILL & STAPLES
// ==========================================

/**
 * Intelligent Approx Auto-Fill based on Indian culinary portion benchmarks
 */
export function getApproxAutoFill(dishName = '', category = '') {
  const name = (dishName || '').toLowerCase().trim();
  const cat = (category || '').toLowerCase().trim();

  // 1. Paneer gravies (Paneer Butter Masala, Shahi Paneer, Kadhai Paneer, etc.)
  if (name.includes('paneer') && (name.includes('butter') || name.includes('makhani') || name.includes('shahi') || name.includes('masala') || cat.includes('curry') || cat.includes('main'))) {
    return {
      gravy_id: 'SUB-MAK-01',
      gravy_name: 'Makhani Gravy Base',
      gravy_qty: 0.20,
      protein_id: 'RM-PANEER',
      protein_name: 'Malai Paneer',
      protein_qty: 0.15,
      oil_qty: 0.02,
      veggie_qty: 0.03,
      flour_qty: 0.0,
      butter_qty: 0.02,
      confidence: 'High (Curry / Paneer Base)'
    };
  }

  // 2. Chicken gravies (Butter Chicken, Chicken Tikka Masala, Chicken Curry)
  if (name.includes('chicken') && (name.includes('butter') || name.includes('curry') || name.includes('masala') || name.includes('makhani') || cat.includes('main'))) {
    const isMakhani = name.includes('butter') || name.includes('makhani');
    return {
      gravy_id: isMakhani ? 'SUB-MAK-01' : 'SUB-BROWN-01',
      gravy_name: isMakhani ? 'Makhani Gravy Base' : 'Bhuna Onion-Tomato Gravy Base',
      gravy_qty: 0.22,
      protein_id: 'RM-CHICKEN',
      protein_name: 'Fresh Farm Chicken',
      protein_qty: 0.20,
      oil_qty: 0.02,
      veggie_qty: 0.04,
      flour_qty: 0.0,
      butter_qty: isMakhani ? 0.025 : 0.01,
      confidence: 'High (Poultry Gravy)'
    };
  }

  // 3. Biryani / Pulao
  if (name.includes('biryani') || name.includes('pulao') || name.includes('fried rice')) {
    const hasChicken = name.includes('chicken') || name.includes('murgh') || name.includes('meat');
    const hasPaneer = name.includes('paneer');
    return {
      gravy_id: 'SUB-YAKHNI-01',
      gravy_name: 'Awadhi Dum Biryani Yakhni / Meat Stock Base',
      gravy_qty: 0.15,
      protein_id: hasPaneer ? 'RM-PANEER' : (hasChicken ? 'RM-CHICKEN' : 'RM-ONION'),
      protein_name: hasPaneer ? 'Malai Paneer' : (hasChicken ? 'Fresh Farm Chicken' : 'Fresh Veggies'),
      protein_qty: (hasChicken || hasPaneer) ? 0.18 : 0.08,
      oil_qty: 0.025,
      veggie_qty: 0.06,
      flour_qty: 0.20, // Rice
      butter_qty: 0.015,
      confidence: 'High (Dum Rice / Biryani Base)'
    };
  }

  // 4. Dal (Dal Makhani, Dal Tadka, Yellow Dal)
  if (name.includes('dal') || name.includes('daal') || name.includes('lentil')) {
    return {
      gravy_id: 'SUB-DAL-01',
      gravy_name: 'Dal Makhani Slow-Cook Base',
      gravy_qty: 0.25,
      protein_id: 'RM-BUTTER',
      protein_name: 'Dairy Butter',
      protein_qty: 0.02,
      oil_qty: 0.015,
      veggie_qty: 0.04,
      flour_qty: 0.0,
      butter_qty: 0.02,
      confidence: 'High (Lentil Base)'
    };
  }

  // 5. Rolls / Wraps / Kathi / Roti / Naan / Paratha
  if (name.includes('roll') || name.includes('wrap') || name.includes('roti') || name.includes('naan') || name.includes('paratha')) {
    const hasPaneer = name.includes('paneer');
    const hasChicken = name.includes('chicken');
    return {
      gravy_id: '',
      gravy_name: 'None (Dry Prep)',
      gravy_qty: 0.0,
      protein_id: hasPaneer ? 'RM-PANEER' : (hasChicken ? 'RM-CHICKEN' : ''),
      protein_name: hasPaneer ? 'Malai Paneer' : (hasChicken ? 'Fresh Chicken' : 'None'),
      protein_qty: (hasPaneer || hasChicken) ? 0.10 : 0.0,
      oil_qty: 0.02,
      veggie_qty: 0.04,
      flour_qty: 0.09, // Maida/Atta
      butter_qty: 0.01,
      confidence: 'High (Bread / Roll Base)'
    };
  }

  // 6. Samosa / Snacks
  if (name.includes('samosa') || cat.includes('snack')) {
    return {
      gravy_id: '',
      gravy_name: 'None (Deep Fry Snack)',
      gravy_qty: 0.0,
      protein_id: 'RM-ONION',
      protein_name: 'Spiced Potato & Peas Masala',
      protein_qty: 0.06,
      oil_qty: 0.02,
      veggie_qty: 0.03,
      flour_qty: 0.05,
      butter_qty: 0.0,
      confidence: 'High (Snacks / Samosa)'
    };
  }

  // 7. Tea / Chai / Beverages
  if (name.includes('tea') || name.includes('chai') || cat.includes('tea') || cat.includes('beverage')) {
    return {
      gravy_id: '',
      gravy_name: 'None (Hot Beverage)',
      gravy_qty: 0.0,
      protein_id: 'RM-MILK',
      protein_name: 'Cow Milk (Full Cream)',
      protein_qty: 0.08,
      oil_qty: 0.0,
      veggie_qty: 0.0,
      flour_qty: 0.0,
      butter_qty: 0.0,
      confidence: 'High (Hot Chai / Beverage)'
    };
  }

  // 8. Masala Coke / Cold Beverages
  if (name.includes('coke') || name.includes('cola')) {
    return {
      gravy_id: '',
      gravy_name: 'None (Chilled Soda / Beverage)',
      gravy_qty: 0.0,
      protein_id: 'RM-COLA',
      protein_name: 'Classic Cola Cans/Syrup',
      protein_qty: 1.0,
      oil_qty: 0.0,
      veggie_qty: 0.005,
      flour_qty: 0.0,
      butter_qty: 0.0,
      confidence: 'High (Soda / Masala Coke)'
    };
  }

  // 6. Generic Snack / Starter / Veg Curry fallback
  return {
    gravy_id: 'SUB-BROWN-01',
    gravy_name: 'Bhuna Onion-Tomato Gravy Base',
    gravy_qty: 0.12,
    protein_id: 'RM-PANEER',
    protein_name: 'Malai Paneer / Veg',
    protein_qty: 0.08,
    oil_qty: 0.02,
    veggie_qty: 0.06,
    flour_qty: 0.04,
    butter_qty: 0.01,
    confidence: 'Moderate (Estimated Generic Profile)'
  };
}

/**
 * Creates or updates a dish's portion composition recipe.
 */
export function saveDishRecipe(recipeData, storeCode = 'DEFAULT') {
  const rawRecipe = (recipeData && typeof recipeData === 'object' && recipeData.recipe && typeof recipeData.recipe === 'object')
    ? recipeData.recipe
    : recipeData;
  const resolvedDishName = rawRecipe?.dish_name || rawRecipe?.name || recipeData?.dish_name || recipeData?.name || '';
  if (!rawRecipe || !resolvedDishName) {
    return { status: 400, data: { success: false, error: 'dish_name is required' } };
  }

  const state = getTenantState(storeCode);
  const explicitRecipeId = rawRecipe.id || recipeData?.dishId;
  if (explicitRecipeId !== undefined && explicitRecipeId !== null && String(explicitRecipeId).trim() !== '') {
    if (!isValidEntityId(String(explicitRecipeId))) {
      return { status: 400, data: { success: false, error: 'Invalid recipe ID characters' } };
    }
  }
  const recipeId = explicitRecipeId || ('REC-' + String(resolvedDishName).toUpperCase().replace(/[^A-Z0-9]/g, '-').slice(0, 16));
  const rawPrice = parseFloat(rawRecipe.selling_price ?? rawRecipe.sellingPrice ?? recipeData?.selling_price ?? recipeData?.sellingPrice);
  const sellingPrice = Number.isFinite(rawPrice) && rawPrice >= 0 ? rawPrice : 200;
  const rawGst = parseFloat(rawRecipe.gst_percentage ?? rawRecipe.gstPercentage);
  const gstPct = Number.isFinite(rawGst) && rawGst >= 0 ? rawGst : 5;

  let components = [];
  const rawComponents = Array.isArray(rawRecipe.components) && rawRecipe.components.length > 0
    ? rawRecipe.components
    : (Array.isArray(rawRecipe.ingredients) && rawRecipe.ingredients.length > 0 ? rawRecipe.ingredients : null);

  if (rawComponents) {
    for (const c of rawComponents) {
      if (!c || typeof c !== 'object') {
        return { status: 400, data: { success: false, error: 'Invalid recipe component payload' } };
      }
      const compId = c.id || c.rawMaterialId || c.material_id;
      if (compId !== undefined && compId !== null && String(compId).trim() !== '' && !isValidEntityId(String(compId))) {
        return { status: 400, data: { success: false, error: 'Invalid recipe component ID characters' } };
      }
    }
    for (const c of rawComponents) {
      const compId = String(c.id || c.rawMaterialId || c.material_id || '').trim();
      const isSub = c.type === 'sub_recipe' || compId.startsWith('SUB-');
      const refObj = isSub ? state.subRecipesStore.get(compId) : state.rawMaterialsStore.get(compId);
      const resolvedName = _sanitizeInventoryText(c.name || refObj?.name || compId, 80);
      const resolvedUnit = _sanitizeInventoryText(c.unit || (isSub ? refObj?.yield_unit : (refObj?.consumption_unit || refObj?.unit)) || 'unit', 24) || 'unit';
      const rawCompQty = c.exact_quantity ?? c.qty ?? c.quantity ?? 0;
      const parsedCompQty = typeof rawCompQty === 'boolean' ? NaN : Number(rawCompQty);
      if (!Number.isFinite(parsedCompQty) || parsedCompQty < 0 || parsedCompQty > 100000) {
        return { status: 400, data: { success: false, error: 'Invalid component quantity' } };
      }
      components.push({
        type: isSub ? 'sub_recipe' : 'raw',
        id: compId,
        name: resolvedName,
        exact_quantity: Math.round(parsedCompQty * 10000) / 10000,
        unit: resolvedUnit
      });
    }
  } else {
    // Construct components from dedicated portion fields
    for (const [label, fieldId] of [['gravy_id', rawRecipe.gravy_id], ['protein_id', rawRecipe.protein_id], ['flour_id', rawRecipe.flour_id]]) {
      if (fieldId !== undefined && fieldId !== null && String(fieldId).trim() !== '' && !isValidEntityId(String(fieldId))) {
        return { status: 400, data: { success: false, error: `Invalid ${label} characters` } };
      }
    }
    if (rawRecipe.gravy_id && parseFloat(rawRecipe.gravy_qty) > 0) {
      const sub = state.subRecipesStore.get(rawRecipe.gravy_id);
      components.push({
        type: 'sub_recipe',
        id: rawRecipe.gravy_id,
        name: sub ? sub.name : 'Gravy Base',
        exact_quantity: parseFloat(rawRecipe.gravy_qty),
        unit: 'Litre'
      });
    }

    if (parseFloat(rawRecipe.oil_qty) > 0) {
      components.push({
        type: 'raw',
        id: 'RM-OIL',
        name: 'Refined Sunflower Oil',
        exact_quantity: parseFloat(rawRecipe.oil_qty),
        unit: 'Litre'
      });
    }

    if (rawRecipe.protein_id && parseFloat(rawRecipe.protein_qty) > 0) {
      const rm = state.rawMaterialsStore.get(rawRecipe.protein_id);
      components.push({
        type: 'raw',
        id: rawRecipe.protein_id,
        name: rm ? rm.name : 'Protein / Main Base',
        exact_quantity: parseFloat(rawRecipe.protein_qty),
        unit: 'kg'
      });
    }

    if (parseFloat(rawRecipe.veggie_qty) > 0) {
      components.push({
        type: 'raw',
        id: 'RM-ONION',
        name: 'Red Onions & Veggies',
        exact_quantity: parseFloat(rawRecipe.veggie_qty),
        unit: 'kg'
      });
    }

    if (parseFloat(rawRecipe.flour_qty) > 0) {
      const flourId = rawRecipe.flour_id || 'RM-MAIDA';
      const rm = state.rawMaterialsStore.get(flourId);
      components.push({
        type: 'raw',
        id: flourId,
        name: rm ? rm.name : 'Flour / Grains',
        exact_quantity: parseFloat(rawRecipe.flour_qty),
        unit: 'kg'
      });
    }

    if (parseFloat(rawRecipe.butter_qty) > 0) {
      components.push({
        type: 'raw',
        id: 'RM-BUTTER',
        name: 'Dairy Butter',
        exact_quantity: parseFloat(rawRecipe.butter_qty),
        unit: 'kg'
      });
    }
  }

  const rawYieldQty = parseInt(rawRecipe.yield_quantity ?? rawRecipe.yieldQuantity ?? 1, 10);
  const yieldQuantity = Number.isFinite(rawYieldQty) && rawYieldQty >= 1 ? Math.min(rawYieldQty, 1000) : 1;

  const rawMenuItemId = (rawRecipe.menu_item_id || recipeData?.dishId) ? String(rawRecipe.menu_item_id || recipeData.dishId).trim() : '';
  if (rawMenuItemId && !isValidEntityId(rawMenuItemId)) {
    return { status: 400, data: { success: false, error: 'Invalid menu_item_id characters' } };
  }
  const sanitizedDishName = _sanitizeInventoryText(resolvedDishName, 120);
  if (!sanitizedDishName) {
    return { status: 400, data: { success: false, error: 'dish_name is required' } };
  }
  const sanitizedCategory = _sanitizeInventoryText(rawRecipe.menu_category || rawRecipe.category || 'Main Course', 60) || 'Main Course';

  const recipe = {
    id: recipeId,
    menu_item_id: rawMenuItemId || recipeId,
    dish_name: sanitizedDishName,
    menu_category: sanitizedCategory,
    selling_price: sellingPrice,
    gst_percentage: gstPct,
    yield_quantity: yieldQuantity,
    components,
    updated_at: new Date().toISOString()
  };

  state.recipesStore.set(recipe.id, recipe);

  // Recalculate live costing for this single dish (per-portion cost = batch cost / yield_quantity)
  let dishCost = 0;
  recipe.components.forEach(comp => {
    const qtyVal = parseFloat(comp.exact_quantity ?? comp.qty ?? 0) || 0;
    const compId = comp.id || comp.rawMaterialId;
    if (comp.type === 'sub_recipe') {
      const sub = state.subRecipesStore.get(compId);
      if (sub) {
        let subBatchTotal = 0;
        sub.ingredients.forEach(ing => {
          const rm = state.rawMaterialsStore.get(ing.material_id);
          if (rm) subBatchTotal += (rm.cost_per_unit * ing.quantity);
        });
        const subCostPerUnit = sub.yield_quantity > 0 ? (subBatchTotal / sub.yield_quantity) : 0;
        dishCost += (subCostPerUnit * qtyVal);
      }
    } else if (compId) {
      const rm = state.rawMaterialsStore.get(compId);
      if (rm) {
        dishCost += (rm.cost_per_unit * qtyVal);
      }
    }
  });

  const roundedCost = Math.round((dishCost / yieldQuantity) * 100) / 100;
  const profitMargin = sellingPrice > 0 ? Math.round(((sellingPrice - roundedCost) / sellingPrice) * 1000) / 10 : 0;

  return {
    status: 200,
    data: {
      success: true,
      message: `Recipe for '${recipe.dish_name}' configured successfully`,
      recipe,
      costing: {
        cost_per_serving: roundedCost,
        selling_price: sellingPrice,
        profit_per_serving: Math.round((sellingPrice - roundedCost) * 100) / 100,
        gross_margin_percentage: profitMargin
      }
    }
  };
}

/**
 * Updates item alert minimum threshold.
 */
export function updateAlertThreshold(materialId, minThreshold, storeCode = 'DEFAULT') {
  if (!materialId) return { status: 400, data: { success: false, error: 'material_id is required' } };
  if (!isValidEntityId(String(materialId))) return { status: 400, data: { success: false, error: 'Invalid material ID' } };
  const thresh = parseFloat(minThreshold);
  if (isNaN(thresh) || thresh < 0) return { status: 400, data: { success: false, error: 'Valid threshold is required' } };

  const state = getTenantState(storeCode);
  let item = state.rawMaterialsStore.get(materialId);
  if (!item) {
    item = state.subRecipesStore.get(materialId);
  }

  if (!item) {
    return { status: 404, data: { success: false, error: 'Item not found in inventory' } };
  }

  item.min_threshold = thresh;

  return {
    status: 200,
    data: {
      success: true,
      message: `Minimum alert threshold for ${item.name} set to ${thresh}`,
      item_id: materialId,
      name: item.name,
      min_threshold: thresh,
      current_stock: item.current_stock,
      is_low: item.current_stock <= thresh
    }
  };
}

/**
 * Records a shopping / mandi purchase intake & expense, incrementing stock immediately.
 */
export function recordRestockExpense(data, storeCode = 'DEFAULT') {
  if (!data || typeof data !== 'object' || !data.material_id) {
    return { status: 400, data: { success: false, error: 'material_id is required' } };
  }
  if (!isValidEntityId(String(data.material_id))) {
    return { status: 400, data: { success: false, error: 'Invalid material ID' } };
  }

  const qty = parseFloat(data.quantity);
  if (isNaN(qty) || qty <= 0) {
    return { status: 400, data: { success: false, error: 'Valid positive quantity is required' } };
  }

  const state = getTenantState(storeCode);
  let item = state.rawMaterialsStore.get(data.material_id);
  if (!item) {
    item = state.subRecipesStore.get(data.material_id);
  }

  if (!item) {
    return { status: 404, data: { success: false, error: 'Material not found in inventory' } };
  }

  item.current_stock = Math.round((item.current_stock + qty) * 100) / 100;

  const unitCost = parseFloat(data.unit_cost) || item.cost_per_unit || 0;
  if (data.unit_cost && !isNaN(unitCost) && unitCost > 0) {
    item.cost_per_unit = unitCost;
  }

  const totalExpense = Math.round(qty * unitCost * 100) / 100;

  const logEntry = {
    id: 'EXP-' + Date.now().toString().slice(-6),
    material_id: item.id,
    name: item.name,
    quantity_added: qty,
    unit: item.consumption_unit || item.yield_unit || 'units',
    unit_cost: unitCost,
    total_expense: totalExpense,
    supplier: data.supplier || item.supplier || 'Local Market / Mandi Shopping',
    notes: data.notes || 'Counter restock intake',
    timestamp: new Date().toISOString()
  };

  state.restockExpensesHistory.unshift(logEntry);

  return {
    status: 200,
    data: {
      success: true,
      message: `Added +${qty} ${logEntry.unit} to ${item.name}. Stock now ${item.current_stock}.`,
      log: logEntry,
      updated_stock: item.current_stock
    }
  };
}

export function getRestockExpenses(storeCode = 'DEFAULT') {
  const state = getTenantState(storeCode);
  return state.restockExpensesHistory;
}

