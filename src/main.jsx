import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { supabase, supabaseConfigured } from './supabase';
import {
 ALLOWED_IMAGE_TYPES,
 availablePaymentMethods,
 computeDeliveryFee,
 computeProductRatingStats,
 generateUniqueProductSlug,
 isAgeValidForProduct,
 isDeliveryChargeConfigured,
 isPantsCategory,
 KIDS_AGES,
 MAX_BULK_PRODUCTS,
 MAX_IMAGE_BYTES,
 MAX_PRODUCT_STOCK,
 maxPurchasableQty,
 normalizeIndianPhone,
 normalizeUtr,
 PAYMENT_METHOD_LABELS,
 parseUniqueList,
 computeOrderTotals,
 hasAvailableStock,
 isSizeValidForProduct,
 isValidUtr,
 sizeOptionsForProduct,
 sortReviewsNewestFirst,
 STOCK_OPTIONS,
 validateCheckoutInput,
 validateImageFile,
 validateProductInput,
 validateReviewInput
} from './storeHelpers';
import './theme.css';
import './app.css';

const money = n => {
 const amount=Number(n);
 return Number.isFinite(amount)?new Intl.NumberFormat('en-IN',{style:'currency',currency:'INR',maximumFractionDigits:2}).format(amount):'Unavailable';
};
const MAX_QTY_PER_PRODUCT = 20;
const paymentWhatsAppUrl = (order, whatsappNumber) => {
 const phone=String(whatsappNumber||'').replace(/\D/g,'');
 if(!phone)return '';
 const message = `Hello, I have completed the UPI payment. Order ID: ${order.id}. Order reference: ${order.order_reference}. Amount: ₹${Number(order.total).toFixed(2)}. I will manually attach the payment screenshot in this chat.`;
 return `https://wa.me/${phone}?text=${encodeURIComponent(message)}`;
};
const slugify = s => String(s||'').toLowerCase().trim().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'');
const categoryKey = s => String(s||'').toLowerCase().replace(/[^a-z0-9]/g,'');
const normalizeDept = d => String(d||'').trim().toLowerCase();
const isUuid = value => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(value||''));
const isValidCheckoutItem = item => isUuid(item?.product_id)
 && Number.isInteger(Number(item?.qty))
 && Number(item.qty)>=1
 && Number(item.qty)<=MAX_QTY_PER_PRODUCT
 && Number.isFinite(Number(item?.price))
 && Number(item.price)>0;
const formatItemVariant = item => {
 const parts=[item?.size,item?.age].map(v=>String(v||'').trim()).filter(Boolean);
 return parts.length?` (${parts.join(', ')})`:'';
};
const defaultSizesForSelection = (department, categoryName='') => {
 const options=sizeOptionsForProduct(department,categoryName);
 const dept=normalizeDept(department);
 if(dept==='women')return ['S','M','L','XL'];
 if(dept==='men')return options.slice(0,4);
 return options.slice(0,2);
};
const createEmptyProductForm = (department='women', categoryName='') => ({
 name:'',
 department,
 category:'',
 category_id:'',
 price:'',
 compare_at_price:'',
 delivery_charge:'',
 stock:'',
 sizes:defaultSizesForSelection(department,categoryName),
 age_options:normalizeDept(department)==='kids'?KIDS_AGES.slice(0,3):[],
 description:'',
 featured:false,
 active:true
});
const createBulkRow = (department='women') => ({
 ...createEmptyProductForm(department),
 localId:uid(),
 files:[],
 primaryIndex:0,
 error:''
});
const productMatchesCategory = (product,category,slug) => {
 if(!category)return false;
 if(category.department&&product.department&&normalizeDept(product.department)!==normalizeDept(category.department))return false;
 if(product.category_id&&isUuid(category.id))return String(product.category_id)===String(category.id);
 return (
  String(product.category_id||'')===String(category.id||'')||
  categoryKey(product.category)===categoryKey(category.name)||
  categoryKey(product.category)===categoryKey(category.slug)||
  slugify(product.category)===slug
 );
};
const CATEGORY_IMAGES={
 sarees:'/images/women/sarees.webp',
 kurtis:'/images/women/kurthis.jpg',
 'dress-materials':'/images/women/dress meterials.webp',
 dupattas:'/images/women/duppatas.jpg',
 'mens-shirts':'/images/men/men shirts.avif',
 shirts:'/images/men/men shirts.avif',
 'mens-trousers':'/images/men/mens trousers.jpg',
 trousers:'/images/men/mens trousers.jpg',
 'casual-wear':'/images/men/casual wear mens.jpg',
 'traditional-wear':'/images/men/traditional wear.avif',
 'kids-frocks':'/images/kids/WhatsApp Image 2026-12-04 at 8.16.40 PM.jpeg',
 'kids-dresses':'/images/kids/kids dresses.avif',
 'kids-traditional-wear':'/images/kids/kids traditional.avif',
 'kids-casual-wear':'/images/kids/kids casual dresses.jpg'
};
const categoryImageFor = slug => Object.entries(CATEGORY_IMAGES).find(([key])=>categoryKey(key)===categoryKey(slug))?.[1];
const readDemo = (k, fallback) => { try { const v=localStorage.getItem('bp_'+k); return v?JSON.parse(v):fallback; } catch { return fallback; } };
const firstRelated = rows => Array.isArray(rows)?rows[0]:rows;
const isDemoProduct = product => String(product?.id || '').startsWith('demo-') || /images\.unsplash\.com|cdn\.yeshbecdn\.com/i.test(String(product?.image_url || product?.imageUrl || ''));
// Hide (never detach) broken images: removing React-managed DOM nodes makes later
// re-renders/unmounts throw "Failed to execute 'removeChild'" and blanks the page.
const removeUnavailableProductImage = event => {
 const image=event.currentTarget;
 const parent=image.parentElement;
 if(parent?.classList.contains('product-image'))parent.style.display='none';
 else image.style.display='none';
};
const productImageUrl = product => {
 const source=String(product?.image_url||product?.imageUrl||'');
 if(!source)return '';
 try {
  const image=new URL(source,location.origin);
  if(image.protocol==='blob:'&&!supabaseConfigured)return source;
  const projectUrl=supabase?.supabaseUrl;
  if(!projectUrl)return '';
  const project=new URL(projectUrl);
  return image.origin===project.origin&&image.pathname.includes('/storage/v1/object/public/product-images/')?image.href:'';
 } catch { return ''; }
};
const productImageUrls = product => {
 const imageRows=Array.isArray(product?.images)?product.images:[];
 const ordered=[...imageRows].sort((a,b)=>(Number(a.sort_order)||0)-(Number(b.sort_order)||0)).map(x=>typeof x==='string'?x:x?.url).filter(Boolean);
 const legacy=productImageUrl(product);
 if(ordered.length){const urls=ordered.map(productImageUrlFromSource).filter(Boolean);if(legacy&&!urls.includes(legacy))urls.unshift(legacy);return urls}
 return legacy?[legacy]:[];
};
const productImageUrlFromSource = source => {
 if(!source)return '';
 try {
  const image=new URL(source,location.origin);
  if(image.protocol==='blob:'&&!supabaseConfigured)return source;
  const projectUrl=supabase?.supabaseUrl;
  if(!projectUrl)return '';
  const project=new URL(projectUrl);
  return image.origin===project.origin&&image.pathname.includes('/storage/v1/object/public/product-images/')?image.href:'';
 } catch { return ''; }
};
function ProductGallery({product}) {
 const images=productImageUrls(product);
 const [activeIndex,setActiveIndex]=useState(0);
 const touchStartRef=useRef(0);
 useEffect(()=>setActiveIndex(0),[product?.id]);
 if(!images.length)return null;
 const move=(delta)=>setActiveIndex(index=>((index+delta+images.length)%images.length));
 return <div className="product-gallery" onTouchStart={e=>{touchStartRef.current=e.changedTouches[0]?.clientX||0}} onTouchEnd={e=>{const end=e.changedTouches[0]?.clientX||touchStartRef.current;if(Math.abs(end-touchStartRef.current)>40)move(end<touchStartRef.current?1:-1)}}><div className="gallery-main"><button type="button" className="gallery-nav gallery-prev" aria-label="Previous product image" onClick={()=>move(-1)}>‹</button><img src={images[activeIndex]} alt={`${product.name} image ${activeIndex+1}`} onLoad={e=>{e.currentTarget.style.display=''}} onError={removeUnavailableProductImage}/>{images.length>1&&<button type="button" className="gallery-nav gallery-next" aria-label="Next product image" onClick={()=>move(1)}>›</button>}</div>{images.length>1&&<div className="gallery-thumbnails">{images.map((url,index)=><button type="button" key={`${url}-${index}`} className={index===activeIndex?'active':''} onClick={()=>setActiveIndex(index)} aria-label={`View product image ${index+1}`}><img src={url} alt="" onError={removeUnavailableProductImage}/></button>)}</div>}</div>;
}
const writeDemo = (k,v) => localStorage.setItem('bp_'+k,JSON.stringify(v));
const uid = () => crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
const loadOrderIdempotencyKey = () => {
 try {
  const saved=sessionStorage.getItem('bp_order_idempotency_key');
  if(saved)return saved;
  const key=uid();
  sessionStorage.setItem('bp_order_idempotency_key',key);
  return key;
 } catch {
  return uid();
 }
};
// The confirmation page is rebuilt from sessionStorage after a refresh, so a customer who reloads
// /order-confirmation still sees the saved order reference, totals and payment instructions.
const CONFIRMATION_KEY='bp_last_confirmation';
const loadSavedConfirmation = () => {
 try {
  const saved=JSON.parse(sessionStorage.getItem(CONFIRMATION_KEY)||'null');
  return saved&&saved.id&&saved.order_reference?saved:null;
 } catch { return null; }
};
const saveConfirmation = order => { try { sessionStorage.setItem(CONFIRMATION_KEY,JSON.stringify(order)); } catch {} };
const DEFAULT_SETTINGS = {
 store_name:'Bulli Pitta Bujji Pitta',
 whatsapp_number:import.meta.env.VITE_WHATSAPP_NUMBER||'',
 contact_email:'',
 store_address:'',
 upi_id:'',
 upi_payee_name:'',
 upi_qr_image_url:'',
 qr_payments_enabled:false,
 offer_enabled:false,
 offer_threshold:0,
 offer_text:'Special store offer',
 admin_notification_email:''
};
const safeImageExtension = (file, fallback='png') => {
 const mimeMap={'image/jpeg':'jpg','image/png':'png','image/webp':'webp'};
 if(file?.type&&mimeMap[file.type])return mimeMap[file.type];
 const raw=String(file?.name||'').split('.').pop()?.toLowerCase()||'';
 return ['jpg','jpeg','png','webp'].includes(raw)?raw:fallback;
};
// supabase.functions.invoke() reports every non-2xx reply as a generic
// "Edge Function returned a non-2xx status code"; read the function's own message instead.
const invokeEdge = async (name, body) => {
 if(!supabase)return {data:null,error:new Error('Supabase is not configured.')};
 const {data,error}=await supabase.functions.invoke(name,{body});
 if(!error)return {data,error:null};
 let message=error.message||'Request failed';
 try{
  const context=error.context;
  if(context&&typeof context.json==='function'){const parsed=await (context.bodyUsed?null:context.clone().json());if(parsed?.message)message=parsed.message}
 }catch{}
 return {data:null,error:new Error(message)};
};
const isMissingRpcError = error => {
 const msg=String(error?.message||'').toLowerCase();
 return error?.code==='PGRST202'||msg.includes('could not find the function')||msg.includes('does not exist');
};

function App(){
 const [route,setRoute]=useState(location.pathname);
 const [mobileMenuOpen,setMobileMenuOpen]=useState(false);
 const [storeLoading,setStoreLoading]=useState(supabaseConfigured);
 const [products,setProducts]=useState(()=>supabaseConfigured?[]:readDemo('products',[]).filter(product=>!isDemoProduct(product)));
 const DEFAULT_CATEGORIES=[
 {id:'default-w-sarees',name:'Sarees',slug:'sarees',department:'women',tagline:'Elegant sarees for every occasion'},
 {id:'default-w-kurtis',name:'Kurtis',slug:'kurtis',department:'women',tagline:'Everyday comfort, timeless style'},
 {id:'default-w-dress',name:'Dress Materials',slug:'dress-materials',department:'women',tagline:'Create a look of your own'},
 {id:'default-w-dupattas',name:'Dupattas',slug:'dupattas',department:'women',tagline:'The finishing touch to every outfit'},
 {id:'default-m-shirts',name:"Men's Shirts",slug:'mens-shirts',department:'men',tagline:'Crisp, comfortable and well-fitted'},
 {id:'default-m-trousers',name:'Trousers',slug:'trousers',department:'men',tagline:'Smart fits for work and weekends'},
 {id:'default-m-casual',name:'Casual Wear',slug:'casual-wear',department:'men',tagline:'Easy everyday style'},
 {id:'default-m-traditional',name:'Traditional Wear',slug:'traditional-wear',department:'men',tagline:'Classic looks for festive days'},
 {id:'default-k-frocks',name:'Kids Frocks',slug:'kids-frocks',department:'kids',tagline:'Twirl-worthy dresses for little ones'},
 {id:'default-k-dresses',name:'Kids Dresses',slug:'kids-dresses',department:'kids',tagline:'Pretty dresses for every party'},
 {id:'default-k-traditional',name:'Kids Traditional Wear',slug:'kids-traditional-wear',department:'kids',tagline:'Festive looks, made for play'},
 {id:'default-k-casual',name:'Kids Casual Wear',slug:'kids-casual-wear',department:'kids',tagline:'Soft, easy outfits for every day'}
 ];
 const [categories,setCategories]=useState(()=>supabaseConfigured?DEFAULT_CATEGORIES:readDemo('categories',DEFAULT_CATEGORIES));
 const SHIPPING_FALLBACK=[{id:'standard',name:'Home Delivery',description:'Delivery to your address',price:50,requires_address:true,active:true}];
 const [shipping,setShipping]=useState(()=>{const stored=readDemo('shipping',SHIPPING_FALLBACK);return Array.isArray(stored)&&stored.length?stored:SHIPPING_FALLBACK});
 const [settings,setSettings]=useState(()=>supabaseConfigured?DEFAULT_SETTINGS:readDemo('settings',DEFAULT_SETTINGS));
 const [cart,setCart]=useState(()=>readDemo('cart',[])
  .filter(item=>!isDemoProduct({id:item.product_id,image_url:item.image_url}))
  .map(item=>({...item,price:isValidCheckoutItem(item)?Number(item.price):Number.NaN})));
 const loadSavedBuyNow = () => { try { return JSON.parse(sessionStorage.getItem('bp_buy_now')||'null'); } catch { return null; } };
 const saveBuyNowState = item => { try { if(item)sessionStorage.setItem('bp_buy_now',JSON.stringify(item)); else sessionStorage.removeItem('bp_buy_now'); } catch {} };
 const loadPostAuthRedirect = () => { try { return sessionStorage.getItem('bp_post_auth_redirect')||''; } catch { return ''; } };
 const savePostAuthRedirect = path => { try { if(path)sessionStorage.setItem('bp_post_auth_redirect',path); else sessionStorage.removeItem('bp_post_auth_redirect'); } catch {} };
 const [buyNowItem,setBuyNowItemState]=useState(loadSavedBuyNow);
 const setBuyNowItem=item=>{saveBuyNowState(item);setBuyNowItemState(item)};
 const [postAuthRedirect,setPostAuthRedirectState]=useState(loadPostAuthRedirect);
 const setPostAuthRedirect=path=>{savePostAuthRedirect(path);setPostAuthRedirectState(path)};
 const [authReady,setAuthReady]=useState(!supabaseConfigured);
 const [detailSize,setDetailSize]=useState('');
 const [detailAge,setDetailAge]=useState('');
 const [placingOrder,setPlacingOrder]=useState(false);
 const submittingOrder=useRef(false);
 const [orderIdempotencyKey,setOrderIdempotencyKey]=useState(loadOrderIdempotencyKey);
 const [checkoutError,setCheckoutError]=useState('');
 const [session,setSession]=useState(null),[profile,setProfile]=useState(null);
 const [toast,setToast]=useState(''),[search,setSearch]=useState(''),[filter,setFilter]=useState('all'),[categoryFilter,setCategoryFilter]=useState('all');
 const [selected,setSelected]=useState(null),[busy,setBusy]=useState(false);
 const [orders,setOrders]=useState(()=>supabaseConfigured?[]:readDemo('orders',[]));
 const [adminTab,setAdminTab]=useState('overview');
 const [loginMode,setLoginMode]=useState('customer');
 const [authEmail,setAuthEmail]=useState(''),[authPassword,setAuthPassword]=useState('');
 const [trackingRef,setTrackingRef]=useState(''),[trackingPhone,setTrackingPhone]=useState(''),[trackingOrder,setTrackingOrder]=useState(null);
 const [otp,setOtp]=useState(''),[otpSent,setOtpSent]=useState(false),[guestSessionToken,setGuestSessionToken]=useState('');
 const [checkout,setCheckout]=useState({name:'',phone:'',address:'',city:'',state:'',pincode:'',payment_method:'upi'});
 const [confirmationOrder,setConfirmationOrder]=useState(loadSavedConfirmation);
 const [upiUtr,setUpiUtr]=useState('');
 const [newProduct,setNewProduct]=useState(()=>createEmptyProductForm('women'));const [newProductFiles,setNewProductFiles]=useState([]);const [newProductPrimary,setNewProductPrimary]=useState(0);
 const [productAdminMode,setProductAdminMode]=useState('single');
 const [bulkRows,setBulkRows]=useState(()=>[createBulkRow('women'),createBulkRow('women')]);
 const [bulkSummary,setBulkSummary]=useState('');
 const [bulkBusy,setBulkBusy]=useState(false);
 const submittingBulk=useRef(false);
 const submittingSingle=useRef(false);
 const [editingProductId,setEditingProductId]=useState(null);
 const [editForm,setEditForm]=useState(null);
 const [stockEditId,setStockEditId]=useState(null);
 const [stockDraft,setStockDraft]=useState('');
 const [adminProductSearch,setAdminProductSearch]=useState('');
 const [adminProductDept,setAdminProductDept]=useState('all');
 const [requestForm,setRequestForm]=useState({reason:'',type:'cancellation'});
 const [requestRows,setRequestRows]=useState([]);
 const [contact,setContact]=useState({name:'',email:'',phone:'',message:''});
 const [notice,setNotice]=useState(()=>loadSavedConfirmation()?.order_reference||'');
 const [storefrontError,setStorefrontError]=useState('');
 const [ratingSummaries,setRatingSummaries]=useState({});
 const demoMode=!supabaseConfigured;
 const isAdmin=profile?.role==='admin'; const isLoggedIn=!!session?.user;

 const notify=m=>setToast(m);
 const go=(path)=>{history.pushState({},'',path);setRoute(path);setSelected(null);setDetailSize('');setDetailAge('');setMobileMenuOpen(false);window.scrollTo(0,0);};
 useEffect(()=>{const pop=()=>{setRoute(location.pathname);setSelected(null);setDetailSize('');setDetailAge('');setMobileMenuOpen(false)};window.addEventListener('popstate',pop);return()=>window.removeEventListener('popstate',pop)},[]);
 useEffect(()=>{setDetailSize('');setDetailAge('')},[route]);
 useEffect(()=>{if(toast){const t=setTimeout(()=>setToast(''),3500);return()=>clearTimeout(t)}},[toast]);
 useEffect(()=>{const elements=document.querySelectorAll('.reveal:not(.is-visible)');if(window.matchMedia('(prefers-reduced-motion: reduce)').matches||!('IntersectionObserver' in window)){elements.forEach(element=>element.classList.add('is-visible'));return}const observer=new IntersectionObserver(entries=>entries.forEach(entry=>{if(entry.isIntersecting){entry.target.classList.add('is-visible');observer.unobserve(entry.target)}}),{threshold:.12,rootMargin:'0px 0px -24px 0px'});elements.forEach(element=>observer.observe(element));return()=>observer.disconnect()},[route,products,categories]);
 useEffect(()=>{writeDemo('cart',cart)},[cart]);
 useEffect(()=>{if(demoMode){writeDemo('products',products);writeDemo('orders',orders);writeDemo('categories',categories);writeDemo('shipping',shipping);writeDemo('settings',settings)}},[products,orders,categories,shipping,settings]);
 useEffect(()=>{if(!supabase)return;supabase.auth.getSession().then(({data})=>{setSession(data.session);setAuthReady(true)});const {data:{subscription}}=supabase.auth.onAuthStateChange((_e,s)=>{setSession(s);setProfile(null);setAuthReady(true)});return()=>subscription.unsubscribe()},[]);
 useEffect(()=>{if(!supabase||!session?.user)return;supabase.from('profiles').select('*').eq('id',session.user.id).maybeSingle().then(({data,error})=>{if(error){notify(error.message);return}setProfile(data||null)})},[session]);

 const fetchAllRows = async buildQuery => {
  const pageSize=1000;
  const rows=[];
  for(let from=0;;from+=pageSize){
   const {data,error}=await buildQuery().range(from,from+pageSize-1);
   if(error)return {data:null,error};
   const batch=data||[];
   rows.push(...batch);
   if(batch.length<pageSize)return {data:rows,error:null};
  }
 };
 const loadRatingSummaries=async()=>{
  if(!supabaseConfigured||!supabase){
   const demoReviews=readDemo('reviews',[]);
   const grouped=new Map();
   for(const r of demoReviews){
    if(!r?.product_id)continue;
    if(!grouped.has(r.product_id))grouped.set(r.product_id,[]);
    grouped.get(r.product_id).push(r);
   }
   const next={};
   for(const [pid,list] of grouped.entries()){
    const st=computeProductRatingStats(list);
    if(st.reviewCount>0){
     next[pid]={
      product_id:pid,
      average_rating:st.averageRating,
      review_count:st.reviewCount,
      rating_1:st.breakdown[1],
      rating_2:st.breakdown[2],
      rating_3:st.breakdown[3],
      rating_4:st.breakdown[4],
      rating_5:st.breakdown[5]
     };
    }
   }
   setRatingSummaries(next);
   return;
  }
  try{
   const {data,error}=await supabase.rpc('get_product_rating_summaries');
   if(error)return;
   const next={};
   for(const row of data||[]){
    if(row?.product_id&&Number(row.review_count)>0)next[row.product_id]=row;
   }
   setRatingSummaries(next);
  }catch{}
 };
 const loadStoreData=async()=>{
  if(!supabaseConfigured||!supabase)return;
  const buildProductQuery=()=>{
   let q=supabase.from('products').select('*').order('created_at',{ascending:false}).order('id',{ascending:false});
   if(!isAdmin)q=q.eq('active',true);
   return q;
  };
  const buildCategoryQuery=()=>{
   let q=supabase.from('categories').select('*').order('sort_order').order('id');
   if(!isAdmin)q=q.eq('active',true);
   return q;
  };
  let shippingQuery=supabase.from('shipping_methods').select('*').order('sort_order');
  if(!isAdmin)shippingQuery=shippingQuery.eq('active',true);
  const settingsTable=isAdmin?'store_settings':'storefront_settings';
  const [p,c,s,st,pi]=await Promise.all([
   fetchAllRows(buildProductQuery),
   fetchAllRows(buildCategoryQuery),
   shippingQuery,
   supabase.from(settingsTable).select('*').limit(1).maybeSingle(),
   fetchAllRows(()=>supabase.from('product_images').select('*').order('sort_order',{ascending:true}).order('id'))
  ]);
  const errors=[p.error,c.error,s.error,st.error,pi.error].filter(Boolean);
  setStorefrontError(errors.length?`Unable to load store data: ${errors.map(error=>error.message).join('; ')}`:'');
  if(!p.error){
   const imageRows=pi.data||[];
   const withImages=(p.data||[]).map(product=>({...product,images:imageRows.filter(image=>image.product_id===product.id)})).filter(product=>!isDemoProduct(product));
   setProducts(withImages);
  }
  if(!c.error)setCategories(c.data||[]);
  if(!s.error)setShipping(s.data||[]);
  if(!st.error&&st.data)setSettings(st.data);
  setStoreLoading(false);
  loadRatingSummaries();
 };
 useEffect(()=>{loadStoreData()},[isAdmin]);

 const cartItems=cart.map(item=>{
  const product=products.find(candidate=>candidate.id===item.product_id);
  return product?{...item,price:Number(product.price),delivery_charge:product.delivery_charge,delivery_charge_configured:product.delivery_charge_configured,stock:product.stock,active:product.active,sizes:product.sizes,age_options:product.age_options}:{...item,price:supabaseConfigured?Number.NaN:Number(item.price)};
 });
 const cartCount=cart.reduce((total,item)=>total+(Number(item.qty)||0),0);
 const cartTotals=computeOrderTotals(cartItems,products);
 const subtotal=cartItems.reduce((sum,item)=>sum+Number(item.price)*Number(item.qty),0);
 const cartDeliveryFee=cartTotals.deliveryFee;
 const cartDeliveryBreakdown=cartTotals.deliveryBreakdown||[];
 const cartDeliveryMissing=cartTotals.unconfiguredProducts||[];
 const checkoutItems=(buyNowItem?[buyNowItem]:cartItems).map(item=>{
  const product=products.find(candidate=>candidate.id===item.product_id);
  return product?{...item,price:Number(product.price),delivery_charge:product.delivery_charge,delivery_charge_configured:product.delivery_charge_configured,stock:product.stock,active:product.active,sizes:product.sizes,age_options:product.age_options}:{...item,price:supabaseConfigured?Number.NaN:Number(item.price)};
 });
 const checkoutTotals=computeOrderTotals(checkoutItems,products);
 const checkoutDeliveryInfo=computeDeliveryFee(checkoutItems,products);
 const checkoutDeliveryFee=Number.isFinite(checkoutTotals.deliveryFee)?checkoutTotals.deliveryFee:checkoutDeliveryInfo.totalDeliveryFee;
 const checkoutDeliveryBreakdown=checkoutTotals.deliveryBreakdown?.length?checkoutTotals.deliveryBreakdown:checkoutDeliveryInfo.breakdown;
 const checkoutDeliveryMissing=checkoutTotals.unconfiguredProducts?.length?checkoutTotals.unconfiguredProducts:checkoutDeliveryInfo.unconfiguredProducts;
 const checkoutStockOk=checkoutItems.every(item=>{
  const product=products.find(candidate=>candidate.id===item.product_id);
  if(supabaseConfigured&&!product)return false;
  if(!product)return true;
  const totalForProduct=checkoutItems.filter(x=>x.product_id===item.product_id).reduce((sum,x)=>sum+Number(x.qty||0),0);
  return product.active===true&&hasAvailableStock(product,totalForProduct)&&isSizeValidForProduct(product,item.size)&&isAgeValidForProduct(product,item.age)&&isDeliveryChargeConfigured(product);
 });
 const checkoutItemsValid=checkoutItems.length>0&&checkoutItems.every(isValidCheckoutItem)&&checkoutStockOk;
 const checkoutSubtotal=checkoutItems.length?(checkoutItemsValid?checkoutTotals.subtotal:Number.NaN):0;
 useEffect(()=>{
  if(route==='/checkout'){
   const goneItem=supabaseConfigured&&storeLoading===false&&checkoutItems.find(item=>!products.some(candidate=>candidate.id===item.product_id));
   if(goneItem)setCheckoutError(`${goneItem.name||'An item in your cart'} is sold out or no longer available. Please remove it from your cart.`);
   else if(checkoutItems.length&&!checkoutItems.every(isValidCheckoutItem))setCheckoutError('Your cart has invalid or outdated item details. Remove the affected item and add it again before placing your order.');
   else if(checkoutDeliveryMissing.length>0)setCheckoutError(`Delivery charge has not been configured by the store for ${checkoutDeliveryMissing.join(', ')}. Checkout cannot proceed until the store sets a delivery charge.`);
   else if(checkoutItems.length&&!checkoutStockOk)setCheckoutError('One or more items in your cart are out of stock, unavailable, or missing a required size or age. Please review your cart.');
   else setCheckoutError('');
  }
 },[route,checkoutItems.length,checkoutItemsValid,checkoutStockOk,checkoutDeliveryMissing.join('|'),products,storeLoading]);

 // Only offer payment options the store has configured; an unconfigured default (UPI with no
 // UPI ID) previously made every first "Place Order" attempt fail with "UPI payment is not configured".
 const paymentMethods=availablePaymentMethods(settings);
 useEffect(()=>{
  if(!paymentMethods.includes(checkout.payment_method))setCheckout(old=>({...old,payment_method:paymentMethods[0]||'cash_on_delivery'}));
 },[paymentMethods.join('|'),checkout.payment_method]);

 const activeProducts=products.filter(p=>p.active===true&&!isDemoProduct(p)&&hasAvailableStock(p,1));
 const add=(p,size='',age='')=>{
  if(p.active!==true)return notify('This product is currently unavailable');
  if(!isUuid(p.id)||!Number.isFinite(Number(p.price))||Number(p.price)<=0)return notify('Product pricing is unavailable. Please contact the store.');
  if(!isAgeValidForProduct(p,age))return notify('Please select an age');
  if(!isSizeValidForProduct(p,size))return notify('Please select a size');
  const maxAllowed=maxPurchasableQty(p);
  if(maxAllowed<=0)return notify('This product is currently out of stock');
  const existingQty=cart.filter(x=>x.product_id===p.id).reduce((total,item)=>total+Number(item.qty||0),0);
  if(existingQty>=maxAllowed)return notify(p.stock!=null&&Number(p.stock)<MAX_QTY_PER_PRODUCT?`Only ${maxAllowed} in stock for ${p.name}`:`You can order up to ${MAX_QTY_PER_PRODUCT} of this product`);
  setCart(old=>{
   const key=[p.id,size||'',age||''].join('|');
   const found=old.find(x=>x.key===key);
   const productQty=old.filter(x=>x.product_id===p.id).reduce((total,item)=>total+Number(item.qty||0),0);
   if(productQty>=maxAllowed)return old;
   return found?old.map(x=>x.key===key?{...x,qty:x.qty+1}:x):[...old,{key,product_id:p.id,name:p.name,price:Number(p.price),delivery_charge:p.delivery_charge,image_url:productImageUrls(p)[0]||'',size,age,qty:1}];
  });
  notify('Added to My Cart');
 };
 const buyNow=(p,size='',age='')=>{
  if(p.active!==true)return notify('This product is currently unavailable');
  if(!isUuid(p.id)||!Number.isFinite(Number(p.price))||Number(p.price)<=0)return notify('Product pricing is unavailable. Please contact the store.');
  if(!isAgeValidForProduct(p,age))return notify('Please select an age');
  if(!isSizeValidForProduct(p,size))return notify('Please select a size');
  if(!hasAvailableStock(p,1))return notify('This product is currently out of stock');
  const item={key:[p.id,size||'',age||''].join('|'),product_id:p.id,name:p.name,price:Number(p.price),delivery_charge:p.delivery_charge,image_url:productImageUrls(p)[0]||'',size,age,qty:1};
  setBuyNowItem(item);setCheckoutError('');
  if(!isLoggedIn)setPostAuthRedirect('/checkout');
  go('/checkout');
 };
 const qty=(key,n)=>setCart(old=>old.map(item=>{
  if(item.key!==key)return item;
  const product=products.find(candidate=>candidate.id===item.product_id);
  const maxForProduct=maxPurchasableQty(product);
  const others=old.filter(other=>other.product_id===item.product_id&&other.key!==item.key).reduce((total,other)=>total+Number(other.qty||0),0);
  const limit=Math.max(1,maxForProduct-others);
  return {...item,qty:Math.max(1,Math.min(limit,Math.floor(Number(n)||1)))};
 }));
 const remove=(key)=>setCart(old=>old.filter(x=>x.key!==key));

 const fetchOrders=async()=>{if(!supabase||!isLoggedIn)return;const {data,error}=await supabase.from('orders').select('*,order_items(*)').order('created_at',{ascending:false});if(error){notify(error.message);return}setOrders(data||[])};
 const fetchAdminRequests=async()=>{
  if(!supabase||!isAdmin)return;
  const [a,b]=await Promise.all([
   supabase.from('cancellation_requests').select('id,status,created_at'),
   supabase.from('exchange_requests').select('id,status,created_at')
  ]);
  if(!a.error&&!b.error)setRequestRows([...(a.data||[]).map(x=>({...x,kind:'cancellation'})),...(b.data||[]).map(x=>({...x,kind:'exchange'}))]);
 };
 useEffect(()=>{if(isAdmin){fetchOrders();fetchAdminRequests()}},[isAdmin,session]);

 const signIn=async(e)=>{
  e.preventDefault();setBusy(true);
  try{
   if(!supabase)throw new Error('Connect Supabase to enable secure account sign-in.');
   const {error}=await supabase.auth.signInWithPassword({email:authEmail.trim(),password:authPassword});
   if(error)throw error;
   const {data:{user:logged}}=await supabase.auth.getUser();
   const {data:who,error:profileError}=await supabase.from('profiles').select('role').eq('id',logged.id).maybeSingle();
   if(profileError)throw profileError;
   if(route==='/admin/login'&&who?.role!=='admin'){notify('Signed in, but this account does not have administrator access');go('/account');return}
   notify('Signed in successfully');
   const pendingRedirect=postAuthRedirect||loadPostAuthRedirect();
   if(route!=='/admin/login'&&pendingRedirect==='/checkout'){
    setPostAuthRedirect('');
    go('/checkout');
   }else{
    setPostAuthRedirect('');
    go(who?.role==='admin'?'/admin':'/account');
   }
  }catch(e){notify(e.message)}finally{setBusy(false)}
 };
 const signUp=async(e)=>{
  e.preventDefault();setBusy(true);
  try{
   if(!supabase)throw new Error('Connect Supabase to enable customer registration.');
   const {data,error}=await supabase.auth.signUp({email:authEmail.trim(),password:authPassword,options:{data:{full_name:checkout.name.trim()||''}}});
   if(error)throw error;
   if(data?.session){
    notify('Account created and signed in');
    const pendingRedirect=postAuthRedirect||loadPostAuthRedirect();
    setPostAuthRedirect('');
    go(pendingRedirect==='/checkout'?'/checkout':'/account');
   }
   else notify('Check your email to confirm your account, then sign in to continue checkout');
  }catch(e){notify(e.message)}finally{setBusy(false)}
 };
 const signOut=async()=>{await supabase?.auth.signOut();setSession(null);setProfile(null);setOrders([]);setPostAuthRedirect('');setEditingProductId(null);setEditForm(null);go('/')};

 const placeOrder=async(e)=>{
  e.preventDefault();
  if(submittingOrder.current||placingOrder||busy)return;
  setCheckoutError('');
  const fail=message=>{setCheckoutError(message);notify(message)};
  if(!isLoggedIn){
   setPostAuthRedirect('/checkout');
   fail('Please log in or create an account before placing an order.');
   return;
  }
  const checkoutItems=(buyNowItem?[buyNowItem]:cartItems).map(item=>{
   const product=products.find(candidate=>candidate.id===item.product_id);
   return product?{...item,price:Number(product.price),delivery_charge:product.delivery_charge,delivery_charge_configured:product.delivery_charge_configured,stock:product.stock,active:product.active,sizes:product.sizes,age_options:product.age_options}:{...item,price:supabaseConfigured?Number.NaN:Number(item.price)};
  });
  const validation=validateCheckoutInput({
   items:checkoutItems,
   products,
   checkout,
   settings,
   supabaseConfigured,
   idempotencyKey:orderIdempotencyKey,
   customerEmail:session?.user?.email||null,
   isLoggedIn
  });
  if(!validation.ok){fail(validation.message);return}
  if(!supabase){fail('Supabase is not configured. The order was not created. Configure VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY.');return}
  submittingOrder.current=true;
  setBusy(true);
  setPlacingOrder(true);
  try{
   const usedOrderKey=orderIdempotencyKey;
   const payload={customer_name:checkout.name.trim(),customer_phone:validation.mobile,customer_email:session?.user?.email||null,delivery_address:checkout.address.trim(),delivery_city:checkout.city.trim(),delivery_state:checkout.state.trim(),delivery_pincode:checkout.pincode.trim(),payment_method:checkout.payment_method,idempotency_key:usedOrderKey,items:checkoutItems.map(x=>({product_id:x.product_id,quantity:Number(x.qty),size:x.size||null,age:x.age||null}))};
   const rpcController=new AbortController();
   const rpcTimeout=setTimeout(()=>rpcController.abort(),25000);
   let rpcResult;
   try{
    rpcResult=await supabase.rpc('place_order',{p_customer:payload}).abortSignal(rpcController.signal);
   }catch(error){
    if(rpcController.signal.aborted)throw new Error('Order request timed out. It may still have been saved; retry safely using the same checkout session.');
    throw error;
   }finally{
    clearTimeout(rpcTimeout);
   }
   if(rpcController.signal.aborted)throw new Error('Order request timed out. It may still have been saved; retry safely using the same checkout session.');
   const {data,error}=rpcResult;
   if(error)throw error;
   if(!data?.order_reference||!data?.id)throw new Error('The order service did not return a saved order reference.');
   const nextOrderKey=uid();
   setOrderIdempotencyKey(nextOrderKey);
   try{sessionStorage.setItem('bp_order_idempotency_key',nextOrderKey)}catch{}
   const confirmed={
    id:data.id,
    order_reference:data.order_reference,
    status:data.status||'pending',
    subtotal:data.subtotal,
    delivery_fee:data.delivery_fee,
    total:data.total,
    payment_method:data.payment_method||checkout.payment_method,
    customer_name:checkout.name.trim(),
    customer_phone:validation.mobile,
    delivery_address:[checkout.address,checkout.city,checkout.state,checkout.pincode].map(s=>s.trim()).filter(Boolean).join(', '),
    created_at:new Date().toISOString(),
    items:checkoutItems.map(x=>({
     product_id:x.product_id,
     product_name:x.name,
     product_image_url:x.image_url||'',
     size:x.size||null,
     age:x.age||null,
     delivery_charge:Number(x.delivery_charge??0),
     quantity:Number(x.qty),
     unit_price:Number(x.price),
     line_total:Number(x.price)*Number(x.qty)
    }))
   };
   setNotice(data.order_reference);
   setConfirmationOrder(confirmed);
   saveConfirmation(confirmed);
   setUpiUtr('');
   setCart([]);
   setBuyNowItem(null);
   // A replayed checkout key returns the order that was already saved instead of a new one.
   notify(data.duplicate?'This order was already placed. Showing its confirmation.':'Your order has been placed successfully');
   go('/order-confirmation');
   loadStoreData();
   Promise.resolve().then(()=>invokeEdge('send-whatsapp-notifications',{action:'dispatch_order',order_id:data.id,idempotency_key:usedOrderKey})).catch(()=>{});
   if(!session){
    Promise.resolve().then(()=>invokeEdge('guest-order-otp',{action:'send',order_reference:data.order_reference,phone:`+91${validation.mobile}`})).then(otpResult=>{
     if(otpResult.error||!otpResult.data?.ok)notify('Your order was placed. Guest tracking SMS could not be sent.');
    }).catch(()=>notify('Your order was placed. Guest tracking SMS could not be sent.'));
   }
  }catch(error){
   const message=error?.message||'Unable to save the order';
   fail(message);
   // Stock/price may have changed (e.g. another customer bought the last unit): refresh the catalogue.
   loadStoreData();
  }finally{
   submittingOrder.current=false;
   setBusy(false);
   setPlacingOrder(false);
  }
 };
 const submitUpiUtr=async(e)=>{e.preventDefault();const utr=normalizeUtr(upiUtr);if(!isValidUtr(utr))return notify('Enter a valid UTR or UPI transaction reference (6-50 letters, numbers or hyphens)');if(!confirmationOrder)return notify('Order details are unavailable');if(!session){notify('Verify this guest order before submitting the UTR');setTrackingRef(notice);setTrackingPhone(normalizeIndianPhone(checkout.phone)||confirmationOrder.customer_phone||checkout.phone);go('/track');return;}if(!supabase)return notify('Supabase is not configured. The UTR was not submitted.');setBusy(true);try{const {error}=await supabase.rpc('submit_upi_payment',{p_order_id:confirmationOrder.id,p_utr:utr});if(error)throw error;setConfirmationOrder(old=>{const next={...old,payment_status:'pending_verification',utr};saveConfirmation(next);return next});setUpiUtr('');notify('UTR submitted. Payment verification is pending.')}catch(e){notify(e.message||'Unable to submit UTR')}finally{setBusy(false)}};
 const track=async(e)=>{e.preventDefault();setBusy(true);setTrackingOrder(null);setOtpSent(false);setOtp('');setGuestSessionToken('');try{if(supabase){const {data,error}=await invokeEdge('guest-order-otp',{action:'send',order_reference:trackingRef.trim(),phone:trackingPhone.trim()});if(error)throw error;if(!data?.ok)throw new Error(data?.message||'We could not verify those details');setOtpSent(true);notify('Verification code sent to the registered contact')}else{const normalized=normalizeIndianPhone(trackingPhone);const found=orders.find(o=>o.order_reference===trackingRef.trim()&&normalizeIndianPhone(o.customer_phone)===normalized);if(!found)throw new Error('Order reference or phone number does not match');setTrackingOrder(found)}}catch(e){notify(e.message)}finally{setBusy(false)}};
 const verifyOtp=async(e)=>{e.preventDefault();setBusy(true);try{const {data,error}=await invokeEdge('guest-order-otp',{action:'verify',order_reference:trackingRef.trim(),phone:trackingPhone.trim(),code:otp.trim()});if(error)throw error;if(!data?.ok)throw new Error(data?.message||'Invalid verification code');setTrackingOrder(data.order);setGuestSessionToken(data.session_token||'');setOtp('')}catch(e){notify(e.message)}finally{setBusy(false)}};
 const submitGuestUpiUtr=async(e)=>{e.preventDefault();const utr=normalizeUtr(upiUtr);if(!isValidUtr(utr))return notify('Enter a valid UTR or UPI transaction reference (6-50 letters, numbers or hyphens)');if(!supabase)return notify('Supabase is not configured. The UTR was not submitted.');if(!guestSessionToken)return notify('Verify your guest order before submitting the UTR');setBusy(true);try{const {data,error}=await invokeEdge('guest-order-otp',{action:'submit_payment',session_token:guestSessionToken,utr});if(error)throw error;if(!data?.ok)throw new Error(data?.message||'Unable to submit UTR');setTrackingOrder(old=>({...old,payment:{status:'pending_verification',utr,submitted_at:new Date().toISOString()}}));setUpiUtr('');notify('UTR submitted. Payment verification is pending.')}catch(e){notify(e.message)}finally{setBusy(false)}};
 const requestChange=async(e)=>{e.preventDefault();if(!trackingOrder)return;setBusy(true);try{if(!supabase)throw new Error('Supabase is not configured. Your request was not submitted.');if(!guestSessionToken)throw new Error('Verify your order before submitting a request');const {data,error}=await invokeEdge('guest-order-otp',{action:'request',session_token:guestSessionToken,request_type:requestForm.type,reason:requestForm.reason});if(error)throw error;if(data&&data.ok===false)throw new Error(data.message||'Unable to submit request');setTrackingOrder(old=>{if(!old)return old;const newReq={id:data?.request_id||uid(),status:'pending',reason:requestForm.reason,created_at:new Date().toISOString()};return requestForm.type==='cancellation'?{...old,cancellation_requests:[newReq,...(old.cancellation_requests||[])]}:{...old,exchange_requests:[newReq,...(old.exchange_requests||[])]}});notify('Your request has been submitted for admin review');setRequestForm({reason:'',type:'cancellation'})}catch(e){notify(e.message)}finally{setBusy(false)}};

 const uploadImageAsset=async(file)=>{
  const check=validateImageFile(file);
  if(!check.ok)throw new Error(check.error);
  if(!supabase)return {url:URL.createObjectURL(file),path:''};
  const ext=safeImageExtension(file,'jpg'),path=`${uid()}.${ext}`;
  const {error}=await supabase.storage.from('product-images').upload(path,file,{upsert:false,contentType:file.type||undefined});
  if(error)throw error;
  const publicUrl=supabase.storage.from('product-images').getPublicUrl(path)?.data?.publicUrl||'';
  if(!publicUrl)throw new Error('Image uploaded but public URL could not be resolved');
  return {url:publicUrl,path};
 };
 const uploadImage=async(file)=>(await uploadImageAsset(file)).url;
 const uploadUpiQr=async(file)=>{
  if(!file)return '';
  const check=validateImageFile(file);
  if(!check.ok){notify(check.error);return ''}
  if(!supabase)return URL.createObjectURL(file);
  const ext=safeImageExtension(file,'png'),path=`owner-qr-${uid()}.${ext}`;
  const {error}=await supabase.storage.from('upi-qr').upload(path,file,{upsert:false,contentType:file.type||undefined});
  if(error){notify(error.message);return ''}
  const url=supabase.storage.from('upi-qr').getPublicUrl(path).data.publicUrl;
  setSettings(old=>({...old,upi_qr_image_url:url,qr_payments_enabled:!!old.upi_id&&!!url}));
  notify('UPI QR uploaded. Click SAVE SETTINGS to publish.');
  return url;
 };

 const categoriesForDepartment = dept => {
  const normalized=normalizeDept(dept);
  const dbForDept=categories.filter(c=>c&&typeof c==='object'&&normalizeDept(c.department)===normalized);
  const activeDb=dbForDept.filter(c=>c.active!==false);
  const usesOnlyDefaults=dbForDept.every(c=>DEFAULT_CATEGORIES.some(d=>categoryKey(d.slug)===categoryKey(c.slug||c.name)||categoryKey(d.name)===categoryKey(c.name)));
  if(dbForDept.length&&!usesOnlyDefaults)return activeDb;
  const knownKeys=new Set(categories.filter(c=>c&&typeof c==='object').flatMap(c=>[categoryKey(c.slug),categoryKey(c.name)]).filter(Boolean));
  const fallback=DEFAULT_CATEGORIES.filter(c=>normalizeDept(c.department)===normalized&&!knownKeys.has(categoryKey(c.slug))&&!knownKeys.has(categoryKey(c.name)));
  return [...activeDb,...fallback];
 };
 const resolveCategoryForSave = async (selectedCategory, dept) => {
  if(!selectedCategory)return null;
  if(!supabase||isUuid(selectedCategory.id))return selectedCategory;
  const slug=selectedCategory.slug||slugify(selectedCategory.name);
  const {data:existing,error:lookupError}=await supabase.from('categories').select('*').eq('slug',slug).maybeSingle();
  if(lookupError)throw lookupError;
  if(existing)return existing;
  const sortOrder=Math.max(0,DEFAULT_CATEGORIES.findIndex(c=>c.slug===slug));
  const {data:created,error:insertError}=await supabase.from('categories').insert({name:selectedCategory.name,slug,department:normalizeDept(dept),tagline:selectedCategory.tagline||null,sort_order:sortOrder,active:true}).select().single();
  if(!insertError&&created)return created;
  if(insertError?.code==='23505'){
   const {data:retried,error:retryError}=await supabase.from('categories').select('*').eq('slug',slug).maybeSingle();
   if(retryError)throw retryError;
   if(retried)return retried;
  }
  throw insertError||new Error('Unable to resolve category');
 };

 const orderFilesWithPrimary = (files, primaryIndex=0) => {
  const ordered=[...(files||[])];
  if(primaryIndex>0&&ordered[primaryIndex])ordered.unshift(...ordered.splice(primaryIndex,1));
  return ordered;
 };
 const isSlugCollisionError = error => {
  if(error?.code!=='23505')return false;
  const text=`${error?.message||''} ${error?.details||''} ${error?.constraint||''}`.toLowerCase();
  return !text.trim()||text.includes('slug')||text.includes('products_slug_key');
 };
 const removeUploadedAssets=async(paths)=>{
  const cleanPaths=(paths||[]).filter(Boolean);
  if(supabase&&cleanPaths.length){
   try{await supabase.storage.from('product-images').remove(cleanPaths)}catch{}
  }
 };
 const insertProductWithUniqueSlug = async ({row,orderedFiles}) => {
  if(supabase){
   const uploaded=[];
   try{
    for(const file of orderedFiles)uploaded.push(await uploadImageAsset(file));
   }catch(uploadError){
    await removeUploadedAssets(uploaded.map(u=>u.path));
    throw uploadError;
   }
   const uploadedUrls=uploaded.map(u=>u.url);
   const uploadedPaths=uploaded.map(u=>u.path);
   let created=null;
   let lastError=null;
   for(let attempt=0;attempt<3;attempt++){
    const slug=generateUniqueProductSlug(row.name);
    const {data,error}=await supabase.from('products').insert({...row,slug,image_url:uploadedUrls[0]||null}).select().single();
    if(!error&&data){created=data;lastError=null;break}
    lastError=error;
    if(!isSlugCollisionError(error))break;
   }
   if(lastError||!created){
    await removeUploadedAssets(uploadedPaths);
    throw lastError||new Error('Unable to save product');
   }
   if(uploadedUrls.length){
    const {error:imageError}=await supabase.from('product_images').insert(uploadedUrls.map((url,i)=>({product_id:created.id,url,sort_order:i})));
    if(imageError){
     // Roll back orphaned product row and uploaded files so partial saves never persist.
     try{await supabase.from('products').delete().eq('id',created.id)}catch{}
     await removeUploadedAssets(uploadedPaths);
     throw imageError;
    }
   }
   return created;
  }
  const urls=orderedFiles.map(file=>URL.createObjectURL(file));
  return {...row,id:uid(),slug:generateUniqueProductSlug(row.name),image_url:urls[0]||null,images:urls.map((url,i)=>({id:uid(),url,sort_order:i}))};
 };
 const saveProduct=async(e)=>{
  e.preventDefault();
  if(submittingSingle.current||busy)return;
  const department=normalizeDept(newProduct.department);
  const availableCategories=categoriesForDepartment(department);
  const validation=validateProductInput(newProduct,{categories:availableCategories,isEdit:false});
  if(!validation.ok){notify(validation.message);return}
  const orderedFiles=orderFilesWithPrimary(newProductFiles,newProductPrimary);
  for(const file of orderedFiles){const check=validateImageFile(file);if(!check.ok){notify(check.error);return}}
  submittingSingle.current=true;
  setBusy(true);
  try{
   const v=validation.value;
   const category=await resolveCategoryForSave(v.selectedCategory,department);
   if(!category||(supabase&&!isUuid(category.id)))throw new Error('Unable to resolve category');
   const categoryName=String(category.name).trim();
   const row={name:v.name,department:normalizeDept(category.department)||department,category_id:category.id,category:categoryName,description:v.description,price:v.price,compare_at_price:v.compare_at_price,delivery_charge:v.delivery_charge,delivery_charge_configured:v.delivery_charge_configured,stock:v.stock,sizes:v.sizes,age_options:v.age_options,featured:v.featured,active:v.active};
   const created=await insertProductWithUniqueSlug({row,orderedFiles});
   if(supabase)await loadStoreData();
   else setProducts(old=>[created,...old]);
   setNewProduct(createEmptyProductForm('women'));
   setNewProductFiles([]);
   setNewProductPrimary(0);
   notify('Product saved');
  }catch(error){notify(error?.message||'Unable to save product')}finally{submittingSingle.current=false;setBusy(false)}
 };
 const updateBulkRow=(localId,updater)=>setBulkRows(old=>old.map(row=>row.localId===localId?{...(typeof updater==='function'?updater(row):{...row,...updater}),error:''}:row));
 const addBulkRow=()=>setBulkRows(old=>{
  if(old.length>=MAX_BULK_PRODUCTS){notify(`You can add up to ${MAX_BULK_PRODUCTS} products at a time`);return old}
  return [...old,createBulkRow('women')];
 });
 const removeBulkRow=localId=>setBulkRows(old=>old.length<=1?[createBulkRow('women')]:old.filter(row=>row.localId!==localId));
 const saveBulkProducts=async(e)=>{
  e.preventDefault();
  if(submittingBulk.current||bulkBusy||busy)return;
  if(!bulkRows.length)return notify('Add at least one product row');
  if(bulkRows.length>MAX_BULK_PRODUCTS)return notify(`You can bulk add at most ${MAX_BULK_PRODUCTS} products at a time`);
  const prepared=[];
  const nextRowsWithErrors=bulkRows.map(row=>{
   const dept=normalizeDept(row.department);
   const validation=validateProductInput(row,{categories:categoriesForDepartment(dept),isEdit:false});
   if(!validation.ok)return {...row,error:validation.message};
   const orderedFiles=orderFilesWithPrimary(row.files,row.primaryIndex);
   for(const file of orderedFiles){
    const check=validateImageFile(file);
    if(!check.ok)return {...row,error:check.error};
   }
   prepared.push({localId:row.localId,row,validated:validation.value,orderedFiles});
   return {...row,error:''};
  });
  if(!prepared.length){
   setBulkRows(nextRowsWithErrors);
   setBulkSummary(`0 saved · ${nextRowsWithErrors.length} row(s) have validation errors. Fix highlighted rows and try again.`);
   notify('Fix the highlighted product row(s) before saving');
   return;
  }
  submittingBulk.current=true;
  setBulkBusy(true);
  setBulkSummary('');
  const categoryCache=new Map();
  const savedIds=new Set();
  const demoCreated=[];
  const errorMap=new Map(nextRowsWithErrors.filter(r=>r.error).map(r=>[r.localId,r.error]));
  try{
   for(const entry of prepared){
    try{
     const v=entry.validated;
     const cacheKey=`${v.department}|${v.selectedCategory.id||v.selectedCategory.slug}`;
     let category=categoryCache.get(cacheKey);
     if(!category){
      category=await resolveCategoryForSave(v.selectedCategory,v.department);
      if(!category||(supabase&&!isUuid(category.id)))throw new Error('Unable to resolve category');
      categoryCache.set(cacheKey,category);
     }
     const categoryName=String(category.name).trim();
     const dbRow={name:v.name,department:normalizeDept(category.department)||v.department,category_id:category.id,category:categoryName,description:v.description,price:v.price,compare_at_price:v.compare_at_price,delivery_charge:v.delivery_charge,delivery_charge_configured:v.delivery_charge_configured,stock:v.stock,sizes:v.sizes,age_options:v.age_options,featured:v.featured,active:v.active};
     const created=await insertProductWithUniqueSlug({row:dbRow,orderedFiles:entry.orderedFiles});
     savedIds.add(entry.localId);
     if(!supabase)demoCreated.push(created);
    }catch(err){
     errorMap.set(entry.localId,err?.message||'Unable to save this product');
    }
   }
   if(savedIds.size){
    if(supabase)await loadStoreData();
    else setProducts(old=>[...demoCreated,...old]);
   }
   const remaining=nextRowsWithErrors.filter(row=>!savedIds.has(row.localId)).map(row=>({...row,error:errorMap.get(row.localId)||row.error||''}));
   const failedCount=remaining.length;
   const savedCount=savedIds.size;
   if(failedCount===0){
    setBulkRows([createBulkRow('women')]);
    setBulkSummary(`Saved all ${savedCount} product(s) successfully.`);
    notify(`Saved ${savedCount} product(s)`);
   }else{
    setBulkRows(remaining);
    setBulkSummary(`Saved ${savedCount} product(s); ${failedCount} failed — fix highlighted row(s) below and retry.`);
    notify(savedCount?`Saved ${savedCount}, ${failedCount} failed`:`${failedCount} product(s) failed — check row errors`);
   }
  }finally{
   submittingBulk.current=false;
   setBulkBusy(false);
  }
 };
 const editProduct=product=>{
  const dept=normalizeDept(product.department)||'women';
  const deptCategories=categoriesForDepartment(dept);
  const matchedCategory=deptCategories.find(c=>String(c.id)===String(product.category_id)||categoryKey(c.name)===categoryKey(product.category)||categoryKey(c.slug)===categoryKey(product.category));
  const rawStock=product.stock===null||product.stock===undefined?Number.NaN:Number(product.stock);
  const normalizedStock=Number.isInteger(rawStock)&&rawStock>=0&&rawStock<=MAX_PRODUCT_STOCK?String(rawStock):'';
  setEditingProductId(product.id);
  setStockEditId(null);
  setEditForm({
   id:product.id,
   slug:product.slug||'',
   name:product.name||'',
   department:dept,
   category_id:matchedCategory?String(matchedCategory.id):'',
   price:String(product.price??''),
   compare_at_price:product.compare_at_price??'',
   delivery_charge:isDeliveryChargeConfigured(product)?String(product.delivery_charge):'',
   stock:normalizedStock,
   sizes:parseUniqueList(product.sizes||[]),
   age_options:parseUniqueList(product.age_options||[]),
   description:product.description||'',
   featured:Boolean(product.featured),
   active:product.active!==false
  });
 };
 const saveEditProduct=async(e)=>{
  e.preventDefault();
  if(!editForm||busy)return;
  const department=normalizeDept(editForm.department);
  const availableCategories=categoriesForDepartment(department);
  const validation=validateProductInput(editForm,{categories:availableCategories,isEdit:true});
  if(!validation.ok){notify(validation.message);return}
  setBusy(true);
  try{
   const v=validation.value;
   const category=await resolveCategoryForSave(v.selectedCategory,department);
   if(!category||(supabase&&!isUuid(category.id)))throw new Error('Unable to resolve category');
   const categoryName=String(category.name).trim();
   const changes={name:v.name,slug:editForm.slug||generateUniqueProductSlug(v.name),department:normalizeDept(category.department)||department,category_id:category.id,category:categoryName,description:v.description,price:v.price,compare_at_price:v.compare_at_price,delivery_charge:v.delivery_charge,delivery_charge_configured:v.delivery_charge_configured,stock:v.stock,sizes:v.sizes,age_options:v.age_options,featured:v.featured,active:v.active,updated_at:new Date().toISOString()};
   if(supabase){
    const {error}=await supabase.from('products').update(changes).eq('id',editForm.id).select().single();
    if(error)throw error;
    await loadStoreData();
   }else{
    setProducts(old=>old.map(item=>item.id===editForm.id?{...item,...changes}:item));
   }
   setEditingProductId(null);
   setEditForm(null);
   notify('Product updated');
  }catch(error){notify(error?.message||'Unable to update product')}finally{setBusy(false)}
 };
 const updateProductStock=product=>{
  setEditingProductId(null);
  setStockEditId(old=>old===product.id?null:product.id);
  const rawStock=product.stock===null||product.stock===undefined?Number.NaN:Number(product.stock);
  setStockDraft(Number.isInteger(rawStock)&&rawStock>=0&&rawStock<=MAX_PRODUCT_STOCK?String(rawStock):'');
 };
 const saveInlineStock=async(product,nextStockValue)=>{
  if(!supabase){notify('Stock editing requires Supabase configuration');return}
  if(nextStockValue===''||nextStockValue===null||nextStockValue===undefined){notify(`Select a stock quantity between 0 and ${MAX_PRODUCT_STOCK}`);return}
  const stockValue=Number(nextStockValue);
  if(!Number.isInteger(stockValue)||stockValue<0||stockValue>MAX_PRODUCT_STOCK){notify(`Select a stock quantity between 0 and ${MAX_PRODUCT_STOCK}`);return}
  setBusy(true);
  try{
   const {data,error}=await supabase.from('products').update({stock:stockValue,updated_at:new Date().toISOString()}).eq('id',product.id).select().single();
   if(error)throw error;
   setProducts(old=>old.map(item=>item.id===product.id?{...item,...data}:item));
   setStockEditId(null);
   notify('Stock updated');
  }catch(error){notify(error?.message||'Unable to update stock')}finally{setBusy(false)}
 };
 const toggleProductActive=async product=>{
  if(!supabase){notify('Product status editing requires Supabase configuration');return}
  setBusy(true);
  try{
   const {data,error}=await supabase.from('products').update({active:product.active===false,updated_at:new Date().toISOString()}).eq('id',product.id).select().single();
   if(error)throw error;
   setProducts(old=>old.map(item=>item.id===product.id?{...item,...data}:item));
   notify(data.active?'Product activated':'Product deactivated');
  }catch(error){notify(error?.message||'Unable to update product status')}finally{setBusy(false)}
 };
 const toggleProductFeatured=async product=>{
  if(!supabase){notify('Product editing requires Supabase configuration');return}
  setBusy(true);
  try{
   const {data,error}=await supabase.from('products').update({featured:!product.featured,updated_at:new Date().toISOString()}).eq('id',product.id).select().single();
   if(error)throw error;
   setProducts(old=>old.map(item=>item.id===product.id?{...item,...data}:item));
   notify(data.featured?'Product marked featured':'Removed from featured');
  }catch(error){notify(error?.message||'Unable to update product')}finally{setBusy(false)}
 };
 const addProductImages=async(product,files)=>{
  if(!supabase){notify('Product image uploads require Supabase Storage');return}
  if(!files.length)return;
  for(const file of files){const check=validateImageFile(file);if(!check.ok){notify(check.error);return}}
  setBusy(true);
  try{
   const existing=[...(product.images||[])];
   const nextSort=Math.max(-1,...existing.map(image=>Number(image.sort_order)||0))+1;
   const urls=[];
   for(const file of files)urls.push(await uploadImage(file));
   const {data:inserted,error}=await supabase.from('product_images').insert(urls.map((url,index)=>({product_id:product.id,url,sort_order:nextSort+index}))).select();
   if(error)throw error;
   const primaryUrl=productImageUrl(product)||productImageUrls(product)[0]||urls[0];
   if(primaryUrl!==product.image_url){const {error:mainImageError}=await supabase.from('products').update({image_url:primaryUrl}).eq('id',product.id);if(mainImageError)throw mainImageError}
   setProducts(old=>old.map(item=>item.id===product.id?{...item,image_url:primaryUrl,images:[...existing,...(inserted||[])]}:item));
   notify('Product images uploaded');
  }catch(error){notify(error?.message||'Unable to upload product images')}finally{setBusy(false)}
 };
 const deleteProduct=async(id)=>{if(!confirm('Delete this product?'))return;try{if(supabase){const {error}=await supabase.from('products').delete().eq('id',id);if(error)throw error}setProducts(old=>old.filter(p=>p.id!==id));notify('Product deleted')}catch(e){notify(e.message)}};
 const removeExistingProductImage=async(product,imageRow)=>{if(!supabase)return notify('Image removal requires Supabase');const {error}=await supabase.from('product_images').delete().eq('id',imageRow.id);if(error)return notify(error.message);const {data:remaining,error:loadError}=await supabase.from('product_images').select('*').eq('product_id',product.id).order('sort_order',{ascending:true});if(loadError)return notify(loadError.message);const mainImage=remaining?.[0]?.url||null;const {error:productError}=await supabase.from('products').update({image_url:mainImage}).eq('id',product.id);if(productError)return notify(productError.message);setProducts(old=>old.map(p=>p.id===product.id?{...p,images:remaining||[],image_url:mainImage}:p));notify('Product image removed')};
 const setPrimaryProductImage=async(product,imageRow)=>{if(!supabase)return notify('Primary image selection requires Supabase');const images=[...(product.images||[])].sort((a,b)=>(Number(a.sort_order)||0)-(Number(b.sort_order)||0));const reordered=[imageRow,...images.filter(image=>image.id!==imageRow.id)];const updates=await Promise.all(reordered.map((image,index)=>supabase.from('product_images').update({sort_order:index}).eq('id',image.id)));const failedUpdate=updates.find(result=>result.error);if(failedUpdate)return notify(failedUpdate.error.message);const {error}=await supabase.from('products').update({image_url:imageRow.url}).eq('id',product.id);if(error)return notify(error.message);setProducts(old=>old.map(p=>p.id===product.id?{...p,image_url:imageRow.url,images:reordered.map((image,index)=>({...image,sort_order:index}))}:p));notify('Main product image updated')};

 const saveContact=async(e)=>{e.preventDefault();try{if(!supabase)throw new Error('Supabase is not configured. Your message was not sent.');const {error}=await supabase.from('contact_messages').insert({name:contact.name.trim(),email:contact.email.trim()||null,phone:contact.phone.trim()||null,message:contact.message.trim()});if(error)throw error;notify('Thank you. Your message has been received.');setContact({name:'',email:'',phone:'',message:''})}catch(e){notify(e.message)}};
 const sendCancelDecision=async(id,approved,note='')=>{try{if(!supabase)throw new Error('Admin request processing requires Supabase configuration.');const {error}=await supabase.rpc('review_cancellation_request',{p_request_id:id,p_approved:approved,p_admin_note:note});if(error)throw error;notify(approved?'Cancellation approved':'Cancellation rejected');if(approved){Promise.resolve().then(()=>invokeEdge('send-whatsapp-notifications',{})).catch(()=>{})}await Promise.all([fetchOrders(),fetchAdminRequests(),loadStoreData()])}catch(e){notify(e.message);throw e}};

 const productGrid=(items)=>storeLoading?<div className="empty product-empty"><p>Loading collection…</p></div>:items.length?<div className="product-grid">{items.map(p=>{const image=productImageUrls(p)[0];const outOfStock=p.stock!==undefined&&p.stock!==null&&Number(p.stock)<=0;const ratingSummary=ratingSummaries[p.id];return <article className="product-card" key={p.id}>{image&&<button className="product-image" onClick={()=>{setSelected(p);go('/product/'+(p.slug||p.id))}}><img src={image} alt={p.name} onError={removeUnavailableProductImage}/>{outOfStock?<span className="product-tag">OUT OF STOCK</span>:p.featured&&<span className="product-tag">FEATURED</span>}</button>}<div className="product-info">{outOfStock&&!image?<span className="product-tag text-tag">OUT OF STOCK</span>:p.featured&&!image&&<span className="product-tag text-tag">FEATURED</span>}<div className="muted small">{[p.department,p.category].filter(Boolean).join(' · ')||'Collection'}</div><h3>{p.name}</h3>{ratingSummary&&Number(ratingSummary.review_count)>0&&<StarRatingDisplay average={ratingSummary.average_rating} count={ratingSummary.review_count} compact/>}<div className="price">{money(p.price)} {p.compare_at_price>p.price&&<del>{money(p.compare_at_price)}</del>}</div><button className="btn btn-outline" onClick={()=>{setSelected(p);go('/product/'+(p.slug||p.id))}}>VIEW DETAILS</button></div></article>})}</div>:<div className="empty product-empty"><span className="empty-mark" aria-hidden="true"></span><h3>Our first collection is on its way</h3><p>We are preparing the first pieces for the store. Please check back soon.</p></div>;

 const header=<><div className="announcement"><span>THOUGHTFULLY CURATED · MADE FOR EVERY MOMENT</span><span className="announcement-mark">✦</span> WELCOME TO SATYA SAI CLOTH STORE</div><header className="masthead"><button className="mobile-menu-toggle" aria-label={mobileMenuOpen?'Close navigation':'Open navigation'} aria-expanded={mobileMenuOpen} onClick={()=>setMobileMenuOpen(!mobileMenuOpen)}><span/><span/><span/></button><button className="wordmark" onClick={()=>go('/')}><span>Bulli Pitta Bujji Pitta</span><small>SATYA SAI CLOTH STORE</small></button><div className="header-actions"><button aria-label="Search products" onClick={()=>go('/shop')}><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.8" cy="10.8" r="6.8"/><path d="m16 16 5 5"/></svg></button><button aria-label="Customer account" onClick={()=>go(isLoggedIn?'/account':'/login')}><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="8" r="3.5"/><path d="M5 21c.5-4 3-6 7-6s6.5 2 7 6"/></svg></button><button className="bag-action" aria-label={`My Cart, ${cartCount} items`} onClick={()=>go('/cart')}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 8h14l1 13H4L5 8Z"/><path d="M9 9V6a3 3 0 0 1 6 0v3"/></svg><span className="cart-count">{cartCount}</span></button></div></header><nav className={`main-nav${mobileMenuOpen?' is-open':''}`} aria-label="Main navigation"><button onClick={()=>{setFilter('women');setCategoryFilter('all');go('/shop')}}>WOMEN</button><button onClick={()=>{setFilter('men');setCategoryFilter('all');go('/shop')}}>MEN</button><button onClick={()=>{setFilter('kids');setCategoryFilter('all');go('/shop')}}>KIDS</button><button onClick={()=>{setFilter('all');setCategoryFilter('all');setSearch('');go('/shop')}}>NEW ARRIVALS</button></nav></>;
 let content=null;
 const categoryCards=(department)=>{
  const shown=categoriesForDepartment(department).slice(0,4);
  return <div className="category-grid">{shown.map(c=>{
   const slug=c.slug||slugify(c.name);
   const image=categoryImageFor(slug);
   return <button className="category-card" key={c.id||c.slug} onClick={()=>{setFilter(department);setCategoryFilter(slug);go('/shop')}}>{image&&<span className="category-photo"><img src={image} alt={c.name} loading="lazy"/></span>}<h3>{c.name}</h3><p>{c.tagline||''}</p><span>EXPLORE</span></button>
  })}</div>
 };

 if(route==='/order-confirmation'&&(!confirmationOrder?.id||!notice)){content=<main className="page narrow empty"><SectionTitle eyebrow="ORDER STATUS" title="Confirmation unavailable"/><p>We can only show an order confirmation after Supabase confirms that the order was saved.</p><button className="btn" onClick={()=>go('/cart')}>RETURN TO MY CART</button></main>}
 else if(route==='/'||route==='/home'){content=<><section className="hero"><div className="hero-content"><p className="eyebrow">SATYA SAI CLOTH STORE <span>✦</span> OUR COLLECTION</p><h1>The secret of great style is to feel good in what you wear</h1><p>Discover lovely styles for every age, every occasion and every little moment.</p><div className="hero-actions"><button className="btn btn-hero" onClick={()=>{setFilter('women');setCategoryFilter('all');go('/shop')}}>SHOP WOMEN'S COLLECTION <span aria-hidden="true">↗</span></button><button className="hero-link" onClick={()=>{setFilter('all');setCategoryFilter('all');go('/shop')}}>EXPLORE ALL COLLECTIONS <span aria-hidden="true">→</span></button></div><div className="hero-caption"><span className="hero-caption-line"/><span>THOUGHTFULLY CHOSEN. BEAUTIFULLY WORN.</span></div></div><div className="hero-index"><span>01</span><i/> A NEW SEASON OF STYLE</div></section><section className="home-band collection-section reveal"><div className="wrap"><SectionTitle eyebrow="CURATED WITH LOVE" title="Women’s Collection"/>{categoryCards('women')}</div></section><section className="home-white collection-section reveal"><div className="wrap"><SectionTitle eyebrow="TIMELESS, REFINED" title="Men’s Collection"/>{categoryCards('men')}</div></section><section className="home-band collection-section reveal"><div className="wrap"><SectionTitle eyebrow="LITTLE MOMENTS, BIG STYLE" title="Kids’ Collection"/>{categoryCards('kids')}</div></section><section className="home-white collection-section reveal"><div className="wrap"><SectionTitle eyebrow="JUST ARRIVED" title="New Arrivals"/>{productGrid(activeProducts.filter(p=>p.featured).concat(activeProducts.filter(p=>!p.featured)).slice(0,8))}</div></section><section className="contact-banner reveal"><div><p className="eyebrow">HERE FOR YOU</p><h2>We'd love to hear from you.</h2><p>Questions about a piece or an order? We're happy to help.</p></div><div className="contact-banner-actions"><button className="btn btn-light" onClick={()=>go('/contact')}>GET IN TOUCH <span aria-hidden="true">↗</span></button>{settings.whatsapp_number&&<a className="contact-whatsapp" href={`https://wa.me/${String(settings.whatsapp_number).replace(/\D/g,'')}`} target="_blank" rel="noreferrer">CHAT ON WHATSAPP <span aria-hidden="true">↗</span></a>}</div></section><section className="thanks"><p>✦ &nbsp; MADE FOR EVERY MOMENT &nbsp; ✦</p><h2>Thank you for shopping with us</h2><span>With love, Satya Sai Clothing Store</span></section></>}
 else if(route==='/shop'){const shopCategories=filter==='all'?['women','men','kids'].flatMap(d=>categoriesForDepartment(d)):categoriesForDepartment(filter);const selectedCategory=shopCategories.find(c=>c&&typeof c==='object'&&((c.slug||slugify(c.name))===categoryFilter||slugify(c.slug||c.name)===categoryFilter));const searchTerm=search.trim().toLowerCase();content=<main className="page"><SectionTitle eyebrow="FIND YOUR STYLE" title="Shop All"/><div className="filters"><input value={search} onChange={e=>setSearch(e.target.value)} placeholder="Search products"/><select value={filter} onChange={e=>{setFilter(e.target.value);setCategoryFilter('all')}}><option value="all">All departments</option><option value="women">Women</option><option value="men">Men</option><option value="kids">Kids</option></select><select value={categoryFilter} onChange={e=>setCategoryFilter(e.target.value)}><option value="all">All categories</option>{shopCategories.map(c=><option key={c.id||c.slug} value={c.slug||slugify(c.name)}>{c.name}</option>)}</select></div>{productGrid(activeProducts.filter(p=>(filter==='all'||normalizeDept(p.department)===filter)&&(!searchTerm||p.name.toLowerCase().includes(searchTerm)||String(p.category||'').toLowerCase().includes(searchTerm))&&(categoryFilter==='all'||productMatchesCategory(p,selectedCategory,categoryFilter))))}</main>}
 else if(route.startsWith('/product/')){const p=selected||activeProducts.find(x=>x.slug===route.split('/')[2]||x.id===route.split('/')[2]);const outOfStock=p&&p.stock!==undefined&&p.stock!==null&&Number(p.stock)<=0;const lowStock=p&&p.stock!==undefined&&p.stock!==null&&Number(p.stock)>0&&Number(p.stock)<=5;const pAges=parseUniqueList(p?.age_options||[]);const pSizes=parseUniqueList(p?.sizes||[]);const pDelConfigured=isDeliveryChargeConfigured(p);const pDelivery=pDelConfigured?Number(p.delivery_charge):Number.NaN;const pSummary=p?ratingSummaries[p.id]:null;content=storeLoading&&!p?<main className="page"><p>Loading product…</p></main>:p?<main className={"page product-detail"+(productImageUrls(p).length?" has-photo":"")}><ProductGallery product={p}/><div><p className="eyebrow">{[p.department,p.category].filter(Boolean).join(' · ')||'COLLECTION'}</p><h1>{p.name}</h1>{pSummary&&Number(pSummary.review_count)>0&&<StarRatingDisplay average={pSummary.average_rating} count={pSummary.review_count}/>}<p className="price big">{money(p.price)} {p.compare_at_price>p.price&&<del>{money(p.compare_at_price)}</del>}</p><p className="muted small">Delivery charge: <b>{pDelConfigured?(pDelivery===0?'Free (₹0)':money(pDelivery)):'Not configured yet by Admin'}</b>{pDelConfigured?' · Charged once per distinct product':''}</p><p>{p.description}</p>{p.fabric_care&&<p className="muted small">{p.fabric_care}</p>}{outOfStock&&<p className="payment-status rejected">Out of Stock</p>}{lowStock&&<p className="muted small">Only {p.stock} left in stock</p>}{pAges.length>0&&<label>Choose age <select id="product-age" value={detailAge} onChange={e=>setDetailAge(e.target.value)}><option value="">Select age</option>{pAges.map(a=><option key={a} value={a}>{a}</option>)}</select></label>}{pSizes.length>0&&<label>Choose size <select id="product-size" value={detailSize} onChange={e=>setDetailSize(e.target.value)}><option value="">Select size</option>{pSizes.map(s=><option key={s} value={s}>{s}</option>)}</select></label>}<div className="product-actions"><button className="btn" disabled={outOfStock} onClick={()=>{if(!detailAge&&pAges.length>0)return notify('Please select an age');if(!detailSize&&pSizes.length>0)return notify('Please select a size');buyNow(p,detailSize,detailAge)}}>BUY NOW</button><button className="btn btn-outline" disabled={outOfStock} onClick={()=>{if(!detailAge&&pAges.length>0)return notify('Please select an age');if(!detailSize&&pSizes.length>0)return notify('Please select a size');add(p,detailSize,detailAge)}}>ADD TO MY CART</button></div></div><ProductReviewsSection product={p} supabase={supabase} session={session} isLoggedIn={isLoggedIn} demoMode={demoMode} notify={notify} onGoLogin={()=>go('/login')} onSummaryChanged={loadRatingSummaries}/></main>:<main className="page empty"><p>This product is sold out or no longer available.</p><button className="btn" onClick={()=>go('/shop')}>BROWSE SHOP</button></main>}
 else if(route==='/cart'||route==='/bag')content=<main className="page"><SectionTitle eyebrow="YOUR SELECTION" title="My Cart"/>{cart.length?<div className="bag-layout"><div>{cartItems.map(x=>{const maxForItem=maxPurchasableQty(x);const unavailable=supabaseConfigured&&!storeLoading&&(x.active!==true||!Number.isFinite(Number(x.price))||maxForItem<=0);const variantLabel=[x.size,x.age].filter(Boolean).join(' · ');const itemDelConfigured=isDeliveryChargeConfigured(x);const itemDel=itemDelConfigured?Number(x.delivery_charge):Number.NaN;return <div className="bag-row" key={x.key}>{x.image_url&&<img src={x.image_url} alt={x.name} onError={removeUnavailableProductImage}/>}<div className="grow"><b>{x.name}</b>{variantLabel&&<p className="muted">{variantLabel}</p>}<p>{money(x.price)} <span className="muted small">· Delivery: {itemDelConfigured?(itemDel===0?'Free (₹0)':`${money(itemDel)} (once per product)`):'Not configured by store'}</span></p>{unavailable&&<p className="muted small">Currently unavailable or out of stock — please remove this item.</p>}<div className="qty"><button aria-label={`Decrease quantity for ${x.name}`} disabled={x.qty<=1} onClick={()=>qty(x.key,x.qty-1)}>−</button><span>{x.qty}</span><button aria-label={`Increase quantity for ${x.name}`} disabled={unavailable||x.qty>=maxForItem} onClick={()=>qty(x.key,x.qty+1)}>+</button><button className="link" onClick={()=>remove(x.key)}>Remove</button></div></div><b>{money(x.price*x.qty)}</b></div>})}</div><aside className="summary"><h3>Order Summary</h3><p>Subtotal <b>{money(subtotal)}</b></p>{cartDeliveryBreakdown.map(d=><p key={d.product_id} className="muted small"><span>Delivery · {d.name}</span><span>{d.delivery_charge===0?'Free (₹0)':money(d.delivery_charge)}</span></p>)}<p>Delivery Charges <b>{cartDeliveryMissing.length?'Not configured':cartDeliveryFee===0?'Free (₹0)':money(cartDeliveryFee)}</b></p><hr/><p>Final Total <b>{cartDeliveryMissing.length?'Unavailable':money(subtotal+cartDeliveryFee)}</b></p>{cartDeliveryMissing.length>0&&<div className="checkout-error" role="alert">Delivery charge has not been configured by the store for {cartDeliveryMissing.join(', ')}. Checkout cannot proceed until configured.</div>}<button className="btn" disabled={cartDeliveryMissing.length>0} onClick={()=>{setBuyNowItem(null);setCheckoutError('');if(!isLoggedIn)setPostAuthRedirect('/checkout');go('/checkout')}}>CONTINUE TO CHECKOUT</button><p className="muted small">{isLoggedIn?'Signed in and ready to check out.':'Login or create an account is required at the next step (your cart will be preserved).'}</p></aside></div>:<div className="empty"><h2>Your cart is waiting</h2><p>Explore our collections and find something lovely.</p><button className="btn" onClick={()=>go('/shop')}>EXPLORE COLLECTION</button></div>}</main>;
 else if(route==='/checkout')content=!authReady?<main className="page narrow"><p className="muted">Checking your account session…</p></main>:!isLoggedIn?<main className="page narrow empty"><SectionTitle eyebrow="CUSTOMER LOGIN REQUIRED" title="Login to Continue"/><p className="muted">Please log in or create a customer account before placing your order. Your cart items, selected sizes, and ages will stay preserved.</p><div className="product-actions" style={{justifyContent:'center'}}><button className="btn" onClick={()=>{setPostAuthRedirect('/checkout');setLoginMode('customer');go('/login')}}>LOGIN</button><button className="btn btn-outline" onClick={()=>{setPostAuthRedirect('/checkout');setLoginMode('register');go('/login')}}>CREATE ACCOUNT</button></div><button className="link" onClick={()=>go('/cart')}>Back to My Cart</button></main>:<main className="page narrow"><SectionTitle eyebrow="ALMOST YOURS" title="Checkout"/><p className="muted">Signed in as <b>{session.user.email}</b>. Product-wise delivery charges apply once per distinct product.</p><form className="form" noValidate onSubmit={placeOrder}>{checkoutError&&<div className="checkout-error" role="alert">{checkoutError}</div>}<div className="form-grid"><label>Full name<input required maxLength="100" autoComplete="name" value={checkout.name} onChange={e=>{setCheckout({...checkout,name:e.target.value});setCheckoutError('')}}/></label><label>Mobile number<input required inputMode="tel" autoComplete="tel" value={checkout.phone} onChange={e=>{setCheckout({...checkout,phone:e.target.value});setCheckoutError('')}}/></label></div><label>Full delivery address<textarea required autoComplete="street-address" value={checkout.address} onChange={e=>{setCheckout({...checkout,address:e.target.value});setCheckoutError('')}}/></label><div className="form-grid"><label>City<input required autoComplete="address-level2" value={checkout.city} onChange={e=>{setCheckout({...checkout,city:e.target.value});setCheckoutError('')}}/></label><label>State<input required autoComplete="address-level1" value={checkout.state} onChange={e=>{setCheckout({...checkout,state:e.target.value});setCheckoutError('')}}/></label><label>PIN code<input required inputMode="numeric" maxLength="6" pattern="[0-9]{6}" autoComplete="postal-code" value={checkout.pincode} onChange={e=>{setCheckout({...checkout,pincode:e.target.value.replace(/\D/g,'').slice(0,6)});setCheckoutError('')}}/></label></div><label>Payment option<select required value={checkout.payment_method} onChange={e=>{setCheckout({...checkout,payment_method:e.target.value});setCheckoutError('')}}>{paymentMethods.map(method=><option key={method} value={method}>{PAYMENT_METHOD_LABELS[method]}</option>)}</select></label>{checkout.payment_method==='upi'&&<div className="payment-details"><h3>UPI Payment</h3>{settings.upi_id?<><p>UPI ID: <b>{settings.upi_id}</b></p>{settings.upi_payee_name&&<p>Payee: {settings.upi_payee_name}</p>}<p className="muted">Complete the payment in your UPI app, then submit the UTR after order placement. Payment remains pending until the store confirms it.</p></>:<p className="muted">UPI payment is not configured by the store yet.</p>}</div>}{checkout.payment_method==='cash_on_delivery'&&<div className="payment-details"><h3>Cash on Delivery</h3><p className="muted">Pay in cash when your order is delivered. Your final total includes the configured delivery charges shown in Order Summary.</p></div>}{checkout.payment_method==='pay_at_store'&&<div className="payment-details"><h3>Pay at Store</h3><p className="muted">Your order remains unpaid until store staff confirms receipt. This payment option does not change your delivery details or delivery total.</p></div>}{checkout.payment_method==='upi_qr'&&<div className="payment-details"><h3>QR Code Payment</h3>{settings.upi_qr_image_url?<img className="upi-qr" src={settings.upi_qr_image_url} alt="Store UPI QR code"/>:<p className="muted">QR payment is not configured by the store yet.</p>}<p>{settings.upi_payee_name&&<>Payee: <b>{settings.upi_payee_name}</b><br/></>}{settings.upi_id&&<>UPI ID: <b>{settings.upi_id}</b></>}</p><p className="muted">Payment remains pending until confirmed by the store.</p></div>}<div className="summary"><h3>Order Summary</h3>{checkoutItems.map(item=><p key={item.key}><span>{item.name}{formatItemVariant(item)} × {item.qty}</span><b>{money(item.price*item.qty)}</b></p>)}<p>Subtotal <b>{money(checkoutSubtotal)}</b></p>{checkoutDeliveryBreakdown.map(d=><p key={d.product_id} className="muted small"><span>Delivery · {d.name}</span><span>{d.delivery_charge===0?'Free (₹0)':money(d.delivery_charge)}</span></p>)}<p>Delivery Charges <b>{checkoutDeliveryMissing.length?'Not configured':checkoutDeliveryFee===0?'Free (₹0)':money(checkoutDeliveryFee)}</b></p><hr/><p>Final Total <b>{checkoutDeliveryMissing.length||!Number.isFinite(checkoutSubtotal)?'Unavailable':money(checkoutSubtotal+checkoutDeliveryFee)}</b></p><p className="muted small">Delivery charge applies once per distinct product regardless of quantity.</p></div><button type="submit" className="btn" disabled={placingOrder||busy||checkoutDeliveryMissing.length>0||(!(buyNowItem||cart.length))}>{placingOrder||busy?'PLACING ORDER…':'PLACE ORDER'}</button></form></main>;
 else if(route==='/order-confirmation')content=(
  <main className="page narrow empty">
   <div className="success-mark">✓</div>
   <SectionTitle eyebrow="THANK YOU" title="Your order is received"/>
   <p>Your order reference is:</p>
   <h2 className="order-ref">{notice}</h2>
   <div className="summary">
    <h3>Order Summary</h3>
    {confirmationOrder.status&&<p>Order Status <b>{confirmationOrder.status}</b></p>}
    {confirmationOrder.customer_name&&<p>Customer <b>{confirmationOrder.customer_name} ({confirmationOrder.customer_phone})</b></p>}
    {confirmationOrder.delivery_address&&<p className="muted small">Delivery Address: {confirmationOrder.delivery_address}</p>}
    {(confirmationOrder.items||[]).length>0&&<div className="order-item-list">{confirmationOrder.items.map((item,idx)=><div className="order-item-chip" key={`${item.product_id||item.product_name}-${idx}`}>{productImageUrlFromSource(item.product_image_url)&&<img className="order-item-thumb" src={productImageUrlFromSource(item.product_image_url)} alt={item.product_name} onError={removeUnavailableProductImage}/>}<div className="grow"><b>{item.product_name}{formatItemVariant(item)}</b><small className="muted">Qty: {item.quantity} × {money(item.unit_price)}{Number(item.delivery_charge||0)>0?` · Del: ${money(item.delivery_charge)}`:''}</small></div><b>{money(item.line_total??(Number(item.unit_price)*Number(item.quantity)))}</b></div>)}</div>}
    <p>Subtotal <b>{money(confirmationOrder.subtotal ?? (Number(confirmationOrder.total) - Number(confirmationOrder.delivery_fee ?? 0)))}</b></p>
    <p>Delivery Charges <b>{Number(confirmationOrder.delivery_fee ?? 0)===0?'Free (₹0)':money(confirmationOrder.delivery_fee ?? 0)}</b></p>
    <hr/>
    <p>Final Total <b>{money(confirmationOrder.total)}</b></p>
   </div>
   <p className="muted">{session?'Your order is linked to your customer account. Open My Orders to view it.':'Keep this reference and your checkout phone number. Guest tracking requires an SMS verification code.'}</p>
   {(confirmationOrder?.payment_method==='upi'||confirmationOrder?.payment_method==='upi_qr')&&
    <div className="payment-confirmation">
     <h3>{confirmationOrder.payment_method==='upi_qr'?'QR Code Payment':'UPI Payment'}</h3>
     {confirmationOrder.payment_method==='upi_qr'&&settings.upi_qr_image_url&&<img className="upi-qr" src={settings.upi_qr_image_url} alt="Store UPI QR code"/>}
     <p><b>Exact amount: {money(confirmationOrder.total)}</b></p>
     {settings.upi_id&&<p>UPI ID: <b>{settings.upi_id}</b></p>}
     {settings.upi_payee_name&&<p>Payee: {settings.upi_payee_name}</p>}
     <p>Complete the payment in your UPI app and submit the UTR after order placement. Payment remains pending verification until the store confirms it.</p>
     {paymentWhatsAppUrl(confirmationOrder,settings.whatsapp_number)?<a className="btn" href={paymentWhatsAppUrl(confirmationOrder,settings.whatsapp_number)} target="_blank" rel="noreferrer">Send Payment Screenshot on WhatsApp</a>:<p className="muted">WhatsApp payment-proof handoff is not configured. Contact the store before sending payment proof.</p>}
     {confirmationOrder.payment_status==='pending_verification'?<p className="payment-status pending">Payment Pending Verification</p>:session?
      <form className="form" onSubmit={submitUpiUtr}>
       <label>UTR / UPI Transaction Reference ID<input required value={upiUtr} onChange={e=>setUpiUtr(e.target.value)} maxLength="50" autoComplete="off"/></label>
       <button className="btn" disabled={busy}>{busy?'SUBMITTING…':'SUBMIT UTR'}</button>
      </form>:
      <p className="muted">Use Track My Order and verify with the SMS code before submitting the UTR.</p>}
    </div>}
   {confirmationOrder?.payment_method==='cash_on_delivery'&&<p className="payment-status">Cash on Delivery</p>}
   {confirmationOrder?.payment_method==='pay_at_store'&&<p className="payment-status">Pay at Store</p>}
   <button className="btn" onClick={()=>{if(session)go('/account');else{setTrackingRef(notice);setTrackingPhone(normalizeIndianPhone(checkout.phone)||confirmationOrder.customer_phone||checkout.phone);go('/track')}}}>{session?'VIEW MY ORDERS':'TRACK MY ORDER'}</button>
  </main>
 );
 else if(route==='/track'){
  const guestCanCancel=trackingOrder&&['pending','confirmed','packed'].includes(trackingOrder.status)&&!(trackingOrder.cancellation_requests||[]).some(r=>r.status==='pending');
  const guestCanExchange=trackingOrder&&trackingOrder.status==='delivered'&&!(trackingOrder.exchange_requests||[]).some(r=>r.status==='pending');
  content=<main className="page narrow"><SectionTitle eyebrow="ORDER UPDATES" title="Track Your Order"/><form className="form" onSubmit={track}><label>Order reference<input required value={trackingRef} onChange={e=>setTrackingRef(e.target.value)} placeholder="BP-2026-…"/></label><label>Phone number used at checkout<input required value={trackingPhone} onChange={e=>setTrackingPhone(e.target.value)}/></label><button className="btn" disabled={busy}>{busy?'VERIFYING…':supabase?'SEND VERIFICATION CODE':'FIND ORDER'}</button></form>{otpSent&&supabase&&<form className="form" onSubmit={verifyOtp}><label>Verification code<input value={otp} onChange={e=>setOtp(e.target.value)} required maxLength="8"/></label><button className="btn" disabled={busy}>{busy?'CHECKING…':'VERIFY & VIEW ORDER'}</button></form>}{trackingOrder&&<div className="tracking-card"><h2>{trackingOrder.order_reference||trackingOrder.orderNumber}</h2><p>Status: <b>{trackingOrder.status}</b></p>{trackingOrder.subtotal!==undefined&&<p>Subtotal: {money(trackingOrder.subtotal)} · Delivery: {money(trackingOrder.delivery_fee??0)}</p>}<p>Total: <b>{money(trackingOrder.total)}</b></p><p>Placed: {new Date(trackingOrder.created_at||trackingOrder.orderDate).toLocaleString()}</p>{(trackingOrder.items||[]).length>0&&<div className="order-item-list">{trackingOrder.items.map((i,idx)=><div className="order-item-chip" key={`${i.product_name}-${idx}`}>{productImageUrlFromSource(i.product_image_url)&&<img className="order-item-thumb" src={productImageUrlFromSource(i.product_image_url)} alt={i.product_name} onError={removeUnavailableProductImage}/>}<div className="grow"><b>{i.product_name}{formatItemVariant(i)}</b><small className="muted">Qty: {i.quantity} × {money(i.unit_price)}{i.delivery_charge!=null?` · Del: ${money(i.delivery_charge)}`:''}</small></div><b>{money(i.line_total??(Number(i.unit_price)*Number(i.quantity)))}</b></div>)}</div>}{trackingOrder.tracking_number&&<p>Courier: {trackingOrder.carrier||'Courier'} · Tracking: {trackingOrder.tracking_number}</p>}{trackingOrder.estimated_delivery&&<p>Estimated delivery: {trackingOrder.estimated_delivery}</p>}{(trackingOrder.order_events||[]).length>0&&<div className="muted small">{trackingOrder.order_events.map((ev,idx)=><p key={idx}>{new Date(ev.created_at).toLocaleString()} — <b>{ev.status}</b>{ev.note?` (${ev.note})`:''}</p>)}</div>}{['upi','upi_qr'].includes(trackingOrder.payment_method)&&<div className="payment-status-card"><h3>UPI Payment</h3>{trackingOrder.payment?.status==='verified'?<p className="payment-status verified">Payment Verified</p>:trackingOrder.payment?.status==='pending_verification'?<p className="payment-status pending">Payment Pending Verification (UTR: {trackingOrder.payment.utr})</p>:<>
   {trackingOrder.payment?.status==='rejected'&&<p className="payment-status rejected">Payment Rejected — submit a valid UTR after contacting the store.{trackingOrder.payment.admin_note?` Note: ${trackingOrder.payment.admin_note}`:''}</p>}
   <form className="form" onSubmit={submitGuestUpiUtr}><label>UTR / UPI Transaction Reference ID<input required value={upiUtr} onChange={e=>setUpiUtr(e.target.value)} maxLength="50" autoComplete="off"/></label><button className="btn" disabled={busy}>{busy?'SUBMITTING…':'SUBMIT UTR'}</button></form>
  </>}</div>}{trackingOrder.payment_method==='cash_on_delivery'&&<p className="payment-status">Cash on Delivery</p>}{trackingOrder.payment_method==='pay_at_store'&&<p className="payment-status">Pay at Store</p>}
  {(trackingOrder.cancellation_requests||[]).map(r=><p className="muted small" key={r.id}>Cancellation request: <b>{r.status}</b> — {r.reason}{r.admin_note?` (${r.admin_note})`:''}</p>)}
  {(trackingOrder.exchange_requests||[]).map(r=><p className="muted small" key={r.id}>Exchange request: <b>{r.status}</b> — {r.reason}{r.admin_note?` (${r.admin_note})`:''}</p>)}
  {(guestCanCancel||guestCanExchange)&&<><h3>Request cancellation or exchange</h3><form className="form" onSubmit={requestChange}><select value={requestForm.type} onChange={e=>setRequestForm({...requestForm,type:e.target.value})}>{guestCanCancel&&<option value="cancellation">Cancellation request</option>}{guestCanExchange&&<option value="exchange">Exchange request</option>}</select><textarea required placeholder="Tell us why…" value={requestForm.reason} onChange={e=>setRequestForm({...requestForm,reason:e.target.value})}/><button className="btn" disabled={busy}>{busy?'SUBMITTING…':'SUBMIT REQUEST'}</button></form></>}</div>}</main>;
 }
 else if(route==='/login')content=<main className="page narrow"><SectionTitle eyebrow="WELCOME BACK" title="Customer Account"/><p className="muted">{postAuthRedirect==='/checkout'?'Sign in or create an account to continue to checkout. Your cart items are preserved.':'Sign in or create an account to place new orders and view your order history.'}</p><form className="form" onSubmit={loginMode==='register'?signUp:signIn}>{loginMode==='register'&&<label>Full name<input value={checkout.name} onChange={e=>setCheckout({...checkout,name:e.target.value})} required/></label>}<label>Email<input type="email" required value={authEmail} onChange={e=>setAuthEmail(e.target.value)}/></label><label>Password<input type="password" minLength="8" required value={authPassword} onChange={e=>setAuthPassword(e.target.value)}/></label><button className="btn" disabled={busy}>{busy?'PLEASE WAIT…':loginMode==='register'?'CREATE CUSTOMER ACCOUNT':'SIGN IN'}</button></form><button className="link" onClick={()=>setLoginMode(loginMode==='register'?'customer':'register')}>{loginMode==='register'?'Already registered? Sign in':'New customer? Create an account'}</button></main>;
 else if(route==='/account')content=!authReady?<main className="page narrow"><p className="muted">Checking your account session…</p></main>:isLoggedIn?<main className="page"><SectionTitle eyebrow="YOUR ACCOUNT" title="My Orders"/><p>{session.user.email}</p><button className="btn btn-outline" onClick={signOut}>SIGN OUT</button><AccountOrders supabase={supabase} session={session} notify={notify}/></main>:<main className="page narrow"><p>Please sign in to view your order history.</p><button className="btn" onClick={()=>go('/login')}>SIGN IN</button></main>;
 else if(route==='/admin/login')content=<main className="page narrow"><SectionTitle eyebrow="STAFF ACCESS" title="Administrator Login"/><p className="muted">Administrator access requires a configured Supabase account with the admin role.</p><form className="form" onSubmit={signIn}><label>Admin email<input type="email" required value={authEmail} onChange={e=>setAuthEmail(e.target.value)}/></label><label>Password<input type="password" required value={authPassword} onChange={e=>setAuthPassword(e.target.value)}/></label><button className="btn" disabled={busy}>{busy?'SIGNING IN…':'SECURE ADMIN SIGN IN'}</button></form></main>;
 else if(route.startsWith('/admin'))content=isAdmin?<main className="page"><SectionTitle eyebrow="STORE MANAGEMENT" title="Admin Dashboard"/><div className="admin-tabs"> {['overview','products','categories','delivery','orders','payments','customers','requests','notifications','settings'].map(t=><button key={t} className={adminTab===t?'active':''} onClick={()=>setAdminTab(t)}>{t.toUpperCase()}</button>)}</div>{adminTab==='overview'&&<div className="admin-stats"><div><b>{products.length}</b><span>Products</span></div><div><b>{orders.length}</b><span>Orders</span></div><div><b>{requestRows.length}</b><span>Requests</span></div></div>}{adminTab==='products'&&(()=>{const selectedNewCategoryName=categoriesForDepartment(newProduct.department).find(c=>String(c.id)===String(newProduct.category_id))?.name||'';const adminSearchTerm=adminProductSearch.trim().toLowerCase();const adminFilteredProducts=products.filter(p=>(adminProductDept==='all'||normalizeDept(p.department)===adminProductDept)&&(!adminSearchTerm||p.name.toLowerCase().includes(adminSearchTerm)||String(p.category||'').toLowerCase().includes(adminSearchTerm)));return <>
  <div className="admin-mode-switch">
   <button type="button" className={productAdminMode==='single'?'btn':'btn btn-outline'} onClick={()=>setProductAdminMode('single')}>Add Single Product</button>
   <button type="button" className={productAdminMode==='bulk'?'btn':'btn btn-outline'} onClick={()=>setProductAdminMode('bulk')}>Bulk Add Products (Up to {MAX_BULK_PRODUCTS})</button>
  </div>
  {productAdminMode==='single'&&<form className="form admin-form" onSubmit={saveProduct}>
   <h3>Add Product</h3>
   <label>Product name<input value={newProduct.name} onChange={e=>setNewProduct({...newProduct,name:e.target.value})} required/></label>
   <label>Department<select required value={newProduct.department} onChange={e=>{const nextDept=e.target.value;setNewProduct({...newProduct,department:nextDept,category_id:'',sizes:defaultSizesForSelection(nextDept,''),age_options:nextDept==='kids'?KIDS_AGES.slice(0,3):[]})}}><option value="women">Women</option><option value="men">Men</option><option value="kids">Kids</option></select></label>
   <label>Category<select required value={newProduct.category_id} onChange={e=>{const catId=e.target.value;const catName=categoriesForDepartment(newProduct.department).find(c=>String(c.id)===String(catId))?.name||'';const allowed=sizeOptionsForProduct(newProduct.department,catName);const kept=parseUniqueList(newProduct.sizes).filter(s=>allowed.includes(s));setNewProduct({...newProduct,category_id:catId,sizes:kept.length?kept:defaultSizesForSelection(newProduct.department,catName)})}}><option value="">Select category</option>{categoriesForDepartment(newProduct.department).map(c=><option key={c.id} value={c.id}>{c.name}</option>)}</select></label>
   <div className="form-grid">
    <label>Price (INR)<input type="number" min="1" value={newProduct.price} onChange={e=>setNewProduct({...newProduct,price:e.target.value})} required/></label>
    <label>Compare-at price<input type="number" min="0" value={newProduct.compare_at_price} onChange={e=>setNewProduct({...newProduct,compare_at_price:e.target.value})}/></label>
    <label>Delivery Charge (INR)<input type="number" min="0" step="0.01" placeholder="Enter 0 or amount" value={newProduct.delivery_charge} onChange={e=>setNewProduct({...newProduct,delivery_charge:e.target.value})} required/></label>
    <label>Stock quantity<select required value={newProduct.stock} onChange={e=>setNewProduct({...newProduct,stock:e.target.value})}><option value="">Select stock</option>{STOCK_OPTIONS.map(n=><option key={n} value={String(n)}>{n}</option>)}</select></label>
   </div>
   <ProductVariantPicker department={newProduct.department} categoryName={selectedNewCategoryName} sizes={newProduct.sizes} ageOptions={newProduct.age_options} onSizesChange={sizes=>setNewProduct(old=>({...old,sizes}))} onAgeOptionsChange={age_options=>setNewProduct(old=>({...old,age_options}))}/>
   <label>Description<textarea value={newProduct.description} onChange={e=>setNewProduct({...newProduct,description:e.target.value})}/></label>
   <label>Upload product images (JPEG/PNG/WebP, max 5MB)<input type="file" accept="image/jpeg,image/png,image/webp" multiple onChange={e=>{const files=Array.from(e.target.files||[]);setNewProductFiles(files);setNewProductPrimary(0)}}/></label>
   {newProductFiles.length>0&&<div className="admin-image-editor"><div className="admin-image-grid">{newProductFiles.map((file,index)=><div key={`${file.name}-${index}`}><img src={URL.createObjectURL(file)} alt={`Product preview ${index+1}`}/><button type="button" className="link" onClick={()=>setNewProductPrimary(index)}>{newProductPrimary===index?'Main image':'Set as main'}</button><button type="button" className="link" onClick={()=>{setNewProductFiles(files=>files.filter((_,i)=>i!==index));if(newProductPrimary===index)setNewProductPrimary(0);else if(newProductPrimary>index)setNewProductPrimary(v=>v-1)}}>Remove</button></div>)}</div></div>}
   <label className="check"><input type="checkbox" checked={newProduct.featured} onChange={e=>setNewProduct({...newProduct,featured:e.target.checked})}/> Featured product</label>
   <label className="check"><input type="checkbox" checked={newProduct.active} onChange={e=>setNewProduct({...newProduct,active:e.target.checked})}/> Active (visible to customers)</label>
   <button className="btn" disabled={busy}>{busy?'SAVING…':'SAVE PRODUCT'}</button>
  </form>}
  {productAdminMode==='bulk'&&<form className="form admin-form bulk-form" noValidate onSubmit={saveBulkProducts}>
   <div className="bulk-header">
    <div><h3>Bulk Add Products ({bulkRows.length} / {MAX_BULK_PRODUCTS})</h3><p className="muted small">Each row validates and saves independently. Identical product names, prices, and descriptions are allowed.</p></div>
    <button type="button" className="btn btn-outline" disabled={bulkBusy||bulkRows.length>=MAX_BULK_PRODUCTS} onClick={addBulkRow}>ADD ANOTHER PRODUCT</button>
   </div>
   {bulkSummary&&<div className="bulk-summary" role="status">{bulkSummary}</div>}
   <div className="bulk-product-list">
    {bulkRows.map((row,idx)=>{
     const rowCategories=categoriesForDepartment(row.department);
     const rowCatName=rowCategories.find(c=>String(c.id)===String(row.category_id))?.name||'';
     return <div key={row.localId} className={`bulk-product-card${row.error?' has-error':''}`}>
      <div className="bulk-card-head">
       <b>Product #{idx+1}</b>
       <button type="button" className="link" disabled={bulkBusy} onClick={()=>removeBulkRow(row.localId)}>{bulkRows.length>1?'Remove Product':'Clear Row'}</button>
      </div>
      {row.error&&<div className="checkout-error" role="alert">{row.error}</div>}
      <div className="form-grid">
       <label>Product name<input value={row.name} onChange={e=>updateBulkRow(row.localId,{name:e.target.value})}/></label>
       <label>Department<select value={row.department} onChange={e=>{const nextDept=e.target.value;updateBulkRow(row.localId,{department:nextDept,category_id:'',sizes:defaultSizesForSelection(nextDept,''),age_options:nextDept==='kids'?KIDS_AGES.slice(0,3):[]})}}><option value="women">Women</option><option value="men">Men</option><option value="kids">Kids</option></select></label>
       <label>Category<select value={row.category_id} onChange={e=>{const catId=e.target.value;const catName=rowCategories.find(c=>String(c.id)===String(catId))?.name||'';const allowed=sizeOptionsForProduct(row.department,catName);const kept=parseUniqueList(row.sizes).filter(s=>allowed.includes(s));updateBulkRow(row.localId,{category_id:catId,sizes:kept.length?kept:defaultSizesForSelection(row.department,catName)})}}><option value="">Select category</option>{rowCategories.map(c=><option key={c.id} value={c.id}>{c.name}</option>)}</select></label>
      </div>
      <div className="form-grid">
       <label>Price (INR)<input type="number" min="1" value={row.price} onChange={e=>updateBulkRow(row.localId,{price:e.target.value})}/></label>
       <label>Compare-at price<input type="number" min="0" value={row.compare_at_price} onChange={e=>updateBulkRow(row.localId,{compare_at_price:e.target.value})}/></label>
       <label>Delivery Charge (INR)<input type="number" min="0" step="0.01" placeholder="Enter 0 or amount" value={row.delivery_charge} onChange={e=>updateBulkRow(row.localId,{delivery_charge:e.target.value})}/></label>
       <label>Stock quantity<select required value={row.stock} onChange={e=>updateBulkRow(row.localId,{stock:e.target.value})}><option value="">Select stock</option>{STOCK_OPTIONS.map(n=><option key={n} value={String(n)}>{n}</option>)}</select></label>
      </div>
      <ProductVariantPicker department={row.department} categoryName={rowCatName} sizes={row.sizes} ageOptions={row.age_options} onSizesChange={sizes=>updateBulkRow(row.localId,{sizes})} onAgeOptionsChange={age_options=>updateBulkRow(row.localId,{age_options})}/>
      <label>Description<textarea value={row.description} onChange={e=>updateBulkRow(row.localId,{description:e.target.value})}/></label>
      <label>Upload product images (JPEG/PNG/WebP, max 5MB)<input type="file" accept="image/jpeg,image/png,image/webp" multiple onChange={e=>{const files=Array.from(e.target.files||[]);updateBulkRow(row.localId,{files,primaryIndex:0})}}/></label>
      {row.files.length>0&&<div className="admin-image-editor"><div className="admin-image-grid">{row.files.map((file,fIdx)=><div key={`${file.name}-${fIdx}`}><img src={URL.createObjectURL(file)} alt={`Row ${idx+1} preview ${fIdx+1}`}/><button type="button" className="link" onClick={()=>updateBulkRow(row.localId,{primaryIndex:fIdx})}>{row.primaryIndex===fIdx?'Main image':'Set as main'}</button><button type="button" className="link" onClick={()=>updateBulkRow(row.localId,old=>{const nextFiles=old.files.filter((_,i)=>i!==fIdx);let nextPrimary=old.primaryIndex;if(nextPrimary===fIdx)nextPrimary=0;else if(nextPrimary>fIdx)nextPrimary-=1;return {...old,files:nextFiles,primaryIndex:nextPrimary}})}>Remove</button></div>)}</div></div>}
      <div className="bulk-checks">
       <label className="check"><input type="checkbox" checked={row.featured} onChange={e=>updateBulkRow(row.localId,{featured:e.target.checked})}/> Featured product</label>
       <label className="check"><input type="checkbox" checked={row.active} onChange={e=>updateBulkRow(row.localId,{active:e.target.checked})}/> Active (visible to customers)</label>
      </div>
     </div>;
    })}
   </div>
   <div className="bulk-actions">
    <button type="button" className="btn btn-outline" disabled={bulkBusy||bulkRows.length>=MAX_BULK_PRODUCTS} onClick={addBulkRow}>ADD ANOTHER PRODUCT ({bulkRows.length}/{MAX_BULK_PRODUCTS})</button>
    <button type="submit" className="btn" disabled={bulkBusy||busy}>{bulkBusy?'SAVING PRODUCTS…':`SAVE ${bulkRows.length} PRODUCT${bulkRows.length===1?'':'S'}`}</button>
   </div>
  </form>}
  <div className="admin-products-toolbar">
   <h3>Products ({adminFilteredProducts.length} of {products.length})</h3>
   <div className="filters">
    <input value={adminProductSearch} onChange={e=>setAdminProductSearch(e.target.value)} placeholder="Filter admin products…"/>
    <select value={adminProductDept} onChange={e=>setAdminProductDept(e.target.value)}><option value="all">All departments</option><option value="women">Women</option><option value="men">Men</option><option value="kids">Kids</option></select>
   </div>
  </div>
  <div className="admin-list">
   {adminFilteredProducts.map(p=>{
    const isEditing=editingProductId===p.id&&editForm;
    const isStockOpen=stockEditId===p.id;
    const editCategories=isEditing?categoriesForDepartment(editForm.department):[];
    const editCatName=isEditing?(editCategories.find(c=>String(c.id)===String(editForm.category_id))?.name||p.category||''):'';
    const editStockNum=isEditing&&editForm.stock!==''?Number(editForm.stock):null;
    const isCurrentlySoldOut=p.stock!==null&&p.stock!==undefined&&Number(p.stock)===0;
    const editStockOptions=isCurrentlySoldOut||editStockNum===0?[0,...STOCK_OPTIONS]:STOCK_OPTIONS;
    const quickStockOptions=[0,...STOCK_OPTIONS];
    return <div key={p.id} className={`admin-product-row${p.stock!==undefined&&Number(p.stock)<=0?' sold-out':''}${isEditing?' is-editing':''}`}>
     {productImageUrl(p)&&<img src={productImageUrl(p)} alt={p.name} onError={removeUnavailableProductImage}/>}
     <span>{p.name}<small>{[p.department,p.category].filter(Boolean).join(' / ')} · {money(p.price)} · Delivery: {isDeliveryChargeConfigured(p)?(Number(p.delivery_charge)===0?'Free (₹0)':money(p.delivery_charge)):'Not configured'} · Stock: {p.stock??'N/A'} · {p.active===false?'Inactive':'Active'}{p.featured?' · Featured':''} · Sizes: {(p.sizes||[]).join(', ')||'No sizes listed'}{(p.age_options||[]).length>0?` · Ages: ${p.age_options.join(', ')}`:''}</small></span>
     <label>Upload more images<input type="file" accept="image/jpeg,image/png,image/webp" multiple aria-label={`Upload images for ${p.name}`} onChange={e=>{const files=Array.from(e.target.files||[]);addProductImages(p,files);e.target.value=''}}/></label>
     <div className="admin-product-images">{(p.images||[]).map(image=><div key={image.id||image.url}><img src={productImageUrlFromSource(image.url)} alt={`${p.name} gallery`} onError={removeUnavailableProductImage}/><button type="button" className="link" onClick={()=>setPrimaryProductImage(p,image)}>{p.image_url===image.url?'Main image':'Set main'}</button><button type="button" className="link" onClick={()=>removeExistingProductImage(p,image)}>Remove</button></div>)}</div>
     <button type="button" className="link" onClick={()=>updateProductStock(p)}>Stock</button>
     <button type="button" className="link" onClick={()=>toggleProductActive(p)}>{p.active===false?'Activate':'Deactivate'}</button>
     <button type="button" className="link" onClick={()=>toggleProductFeatured(p)}>{p.featured?'Unfeature':'Feature'}</button>
     <button type="button" className="link" onClick={()=>editProduct(p)}>Edit</button>
     <button type="button" className="link" onClick={()=>deleteProduct(p.id)}>Delete</button>
     {isStockOpen&&<div className="inline-stock-editor">
      <label>Stock for {p.name}<select required value={stockDraft} onChange={e=>setStockDraft(e.target.value)}><option value="">Select stock</option>{quickStockOptions.map(n=><option key={n} value={String(n)}>{n===0?'0 (Sold out)':n}</option>)}</select></label>
      <button type="button" className="btn" disabled={busy} onClick={()=>saveInlineStock(p,stockDraft)}>SAVE STOCK</button>
      <button type="button" className="link" onClick={()=>setStockEditId(null)}>Cancel</button>
     </div>}
     {isEditing&&<form className="form admin-edit-form" onSubmit={saveEditProduct}>
      <h4>Edit Product</h4>
      <div className="form-grid">
       <label>Product name<input required value={editForm.name} onChange={e=>setEditForm({...editForm,name:e.target.value})}/></label>
       <label>Department<select required value={editForm.department} onChange={e=>{const nextDept=e.target.value;setEditForm({...editForm,department:nextDept,category_id:'',age_options:nextDept==='kids'?(editForm.age_options?.length?editForm.age_options:KIDS_AGES.slice(0,3)):[]})}}><option value="women">Women</option><option value="men">Men</option><option value="kids">Kids</option></select></label>
       <label>Category<select required value={editForm.category_id} onChange={e=>setEditForm({...editForm,category_id:e.target.value})}><option value="">Select category</option>{editCategories.map(c=><option key={c.id} value={c.id}>{c.name}</option>)}</select></label>
      </div>
      <div className="form-grid">
       <label>Price (INR)<input type="number" min="1" required value={editForm.price} onChange={e=>setEditForm({...editForm,price:e.target.value})}/></label>
       <label>Compare-at price<input type="number" min="0" value={editForm.compare_at_price} onChange={e=>setEditForm({...editForm,compare_at_price:e.target.value})}/></label>
       <label>Delivery Charge (INR)<input type="number" min="0" step="0.01" placeholder="Leave blank to deactivate" value={editForm.delivery_charge} onChange={e=>setEditForm({...editForm,delivery_charge:e.target.value})}/></label>
       <label>Stock quantity<select required value={editForm.stock} onChange={e=>setEditForm({...editForm,stock:e.target.value})}><option value="">Select stock</option>{editStockOptions.map(n=><option key={n} value={String(n)}>{n===0?'0 (Sold out)':n}</option>)}</select></label>
      </div>
      <div><button type="button" className="link" onClick={()=>setEditForm({...editForm,delivery_charge:''})}>Remove / Deactivate Delivery Charge</button></div>
      <ProductVariantPicker department={editForm.department} categoryName={editCatName} sizes={editForm.sizes} ageOptions={editForm.age_options} onSizesChange={sizes=>setEditForm(old=>({...old,sizes}))} onAgeOptionsChange={age_options=>setEditForm(old=>({...old,age_options}))}/>
      <label>Description<textarea value={editForm.description} onChange={e=>setEditForm({...editForm,description:e.target.value})}/></label>
      <div className="bulk-checks">
       <label className="check"><input type="checkbox" checked={editForm.featured} onChange={e=>setEditForm({...editForm,featured:e.target.checked})}/> Featured product</label>
       <label className="check"><input type="checkbox" checked={editForm.active} onChange={e=>setEditForm({...editForm,active:e.target.checked})}/> Active (visible to customers)</label>
      </div>
      <div className="bulk-actions">
       <button type="submit" className="btn" disabled={busy}>{busy?'SAVING…':'SAVE CHANGES'}</button>
       <button type="button" className="btn btn-outline" onClick={()=>{setEditingProductId(null);setEditForm(null)}}>CANCEL</button>
      </div>
     </form>}
    </div>;
   })}
  </div>
 </>;})()}{adminTab==='categories'&&<div className="admin-list"><h3>Categories</h3><form className="form" onSubmit={async e=>{e.preventDefault();const fd=new FormData(e.currentTarget);const catName=String(fd.get('name')||'').trim();const dept=String(fd.get('department')||'women');const row={name:catName,slug:slugify(catName),department:dept,active:true};try{if(!supabase)throw new Error('Category creation requires Supabase configuration.');const {data:created,error}=await supabase.from('categories').insert(row).select().single();if(error)throw error;setCategories(old=>[...old,created]);e.currentTarget.reset();notify('Category added')}catch(err){notify(err.message)}}}><label>Category name<input name="name" required/></label><label>Department<select name="department"><option value="women">Women</option><option value="men">Men</option><option value="kids">Kids</option></select></label><button className="btn">ADD CATEGORY</button></form>{categories.map(c=><div key={c.id||c.slug}><span><b>{c.name}</b><small>{c.department} · {c.active===false?'Inactive':'Active'}</small></span>{isUuid(c.id)&&<><button type="button" className="link" onClick={async()=>{const {data,error}=await supabase.from('categories').update({active:c.active===false}).eq('id',c.id).select().single();if(error)notify(error.message);else{setCategories(old=>old.map(x=>x.id===c.id?data:x));notify(data.active?'Category activated':'Category deactivated')}}}>{c.active===false?'Activate':'Deactivate'}</button><button type="button" className="link" onClick={async()=>{if(!confirm('Delete this category?'))return;const {error}=await supabase.from('categories').delete().eq('id',c.id);if(error)notify(error.message);else{setCategories(old=>old.filter(x=>x.id!==c.id));notify('Category deleted')}}}>Delete</button></>}</div>)}</div>}{adminTab==='delivery'&&<AdminDeliveryManager products={products} supabase={supabase} notify={notify} onSaved={loadStoreData} shipping={shipping} setShipping={setShipping} isUuid={isUuid} uid={uid} money={money}/>} {adminTab==='orders'&&<AdminOrders supabase={supabase} notify={notify} onOrdersChanged={()=>{fetchOrders();loadStoreData()}}/>}{adminTab==='payments'&&<AdminPayments supabase={supabase} notify={notify} onPaymentsChanged={()=>{fetchOrders()}}/>}{adminTab==='customers'&&<AdminCustomers supabase={supabase}/>}{adminTab==='notifications'&&<AdminNotifications supabase={supabase} notify={notify}/>}{adminTab==='requests'&&<AdminRequests supabase={supabase} sendDecision={sendCancelDecision} notify={notify} onRequestsChanged={()=>{fetchOrders();fetchAdminRequests();loadStoreData()}}/>}{adminTab==='settings'&&<form className="form" onSubmit={async e=>{e.preventDefault();try{const payload={id:1,store_name:String(settings.store_name||'Bulli Pitta Bujji Pitta').trim(),whatsapp_number:String(settings.whatsapp_number||'').trim()||null,contact_email:String(settings.contact_email||'').trim()||null,store_address:String(settings.store_address||'').trim()||null,upi_id:String(settings.upi_id||'').trim()||null,upi_payee_name:String(settings.upi_payee_name||'').trim()||null,upi_qr_image_url:String(settings.upi_qr_image_url||'').trim()||null,qr_payments_enabled:Boolean(settings.qr_payments_enabled&&settings.upi_id&&settings.upi_qr_image_url),offer_enabled:Boolean(settings.offer_enabled),offer_threshold:Math.max(0,Number(settings.offer_threshold)||0),offer_text:String(settings.offer_text||'').trim()||null,admin_notification_email:String(settings.admin_notification_email||'').trim()||null,updated_at:new Date().toISOString()};if(supabase){const {data,error}=await supabase.from('store_settings').upsert(payload).select().single();if(error)throw error;if(data)setSettings(data)}else{writeDemo('settings',payload)}notify('Settings saved')}catch(err){notify(err.message)}}}><h3>Store Settings</h3><label>Store name<input value={settings.store_name||''} onChange={e=>setSettings({...settings,store_name:e.target.value})}/></label><label>WhatsApp number<input value={settings.whatsapp_number||''} onChange={e=>setSettings({...settings,whatsapp_number:e.target.value})}/></label><label>Contact email<input type="email" value={settings.contact_email||''} onChange={e=>setSettings({...settings,contact_email:e.target.value})}/></label> <label>Store address<input value={settings.store_address||''} onChange={e=>setSettings({...settings,store_address:e.target.value})}/></label><h3>UPI QR Payment Settings</h3><label>Store owner's UPI ID<input value={settings.upi_id||''} onChange={e=>setSettings({...settings,upi_id:e.target.value.trim(),qr_payments_enabled:!!e.target.value.trim()&&!!settings.upi_qr_image_url&&settings.qr_payments_enabled})}/></label><label>UPI payee / display name<input value={settings.upi_payee_name||''} onChange={e=>setSettings({...settings,upi_payee_name:e.target.value})}/></label><label>Upload owner UPI QR image<input type="file" accept="image/jpeg,image/png,image/webp" onChange={e=>uploadUpiQr(e.target.files?.[0])}/></label>{settings.upi_qr_image_url&&<img className="upi-qr settings-qr" src={settings.upi_qr_image_url} alt="Configured owner UPI QR"/>}<label className="check"><input type="checkbox" checked={!!settings.qr_payments_enabled} disabled={!settings.upi_id||!settings.upi_qr_image_url} onChange={e=>setSettings({...settings,qr_payments_enabled:e.target.checked})}/> Enable UPI QR payments</label><label>Admin notification email<input type="email" value={settings.admin_notification_email||''} onChange={e=>setSettings({...settings,admin_notification_email:e.target.value})}/></label><label className="check"><input type="checkbox" checked={!!settings.offer_enabled} onChange={e=>setSettings({...settings,offer_enabled:e.target.checked})}/> Enable offer notice</label><label>Offer threshold (INR)<input type="number" min="0" value={settings.offer_threshold||0} onChange={e=>setSettings({...settings,offer_threshold:Number(e.target.value)})}/></label><label>Offer text<input value={settings.offer_text||''} onChange={e=>setSettings({...settings,offer_text:e.target.value})}/></label><button className="btn">SAVE SETTINGS</button></form>}</main>:<main className="page narrow"><SectionTitle eyebrow="RESTRICTED AREA" title="Admin Access Required"/><p>Please sign in with an administrator account.</p><button className="btn" onClick={()=>go('/admin/login')}>ADMIN LOGIN</button></main>;
 else if(route==='/contact')content=<main className="page narrow"><SectionTitle eyebrow="WE'D LOVE TO HEAR FROM YOU" title="Contact Us"/><form className="form" onSubmit={saveContact}><label>Name<input required value={contact.name} onChange={e=>setContact({...contact,name:e.target.value})}/></label><label>Email<input type="email" value={contact.email} onChange={e=>setContact({...contact,email:e.target.value})}/></label><label>Phone<input value={contact.phone} onChange={e=>setContact({...contact,phone:e.target.value})}/></label><label>Message<textarea required value={contact.message} onChange={e=>setContact({...contact,message:e.target.value})}/></label><button className="btn">SEND MESSAGE</button></form>{settings.whatsapp_number&&<a className="btn btn-outline" href={`https://wa.me/${String(settings.whatsapp_number).replace(/\D/g,'')}`} target="_blank" rel="noreferrer">CHAT ON WHATSAPP</a>}</main>;
 else content=<main className="page narrow"><SectionTitle eyebrow="WELCOME" title="Page not found"/><button className="btn" onClick={()=>go('/')}>GO HOME</button></main>;
 if(storefrontError)content=<><div className="checkout-error" role="alert">{storefrontError}</div>{content}</>;
 return <><div className="announcement-shell">{header}</div>{settings.offer_enabled&&Number(settings.offer_threshold)>0&&settings.offer_text&&<div className="offer-strip">{settings.offer_text} · {money(settings.offer_threshold)}</div>}{content}<footer className="footer"><div className="footer-main"><div className="footer-about"><button className="footer-brand" onClick={()=>go('/')}>BULLI PITTA BUJJI PITTA</button><p className="footer-store-name">SATYA SAI CLOTH STORE</p><p>Thank you for shopping with us</p><p>With love, Satya Sai Clothing Store</p>{settings.store_address&&<p className="footer-address">{settings.store_address}</p>}</div><div className="footer-column"><h3>EXPLORE</h3><button onClick={()=>go('/shop')}>Shop collections</button><button onClick={()=>go('/track')}>Track an order</button><button onClick={()=>go('/cart')}>My Cart</button><button onClick={()=>go('/admin/login')}>Admin sign in</button></div><div className="footer-column footer-contact"><h3>CONTACT</h3>{settings.contact_email&&<a href={`mailto:${settings.contact_email}`}>{settings.contact_email}</a>}{settings.store_address&&<p>{settings.store_address}</p>}{settings.whatsapp_number&&<a href={`https://wa.me/${String(settings.whatsapp_number).replace(/\D/g,'')}`} target="_blank" rel="noreferrer">Chat on WhatsApp <span aria-hidden="true">↗</span></a>}<button onClick={()=>go('/contact')}>Send us a message <span aria-hidden="true">→</span></button></div></div><div className="footer-bottom"><span>© {new Date().getFullYear()} BULLI PITTA BUJJI PITTA</span><span>CURATED WITH LOVE · SATYA SAI CLOTH STORE</span></div></footer>{settings.whatsapp_number&&<a className="wa-float" href={`https://wa.me/${String(settings.whatsapp_number).replace(/\D/g,'')}`} target="_blank" rel="noreferrer" aria-label="Chat with us on WhatsApp"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11.6a8 8 0 0 1-11.8 7l-4.2 1.1 1.1-4.1A8 8 0 1 1 20 11.6Z"/><path d="M9 8.3c.4-.7.8-.6 1.1-.1l.8 1.2c.2.3.1.6-.2.9l-.5.6c.7 1.3 1.8 2.3 3.1 2.8l.5-.6c.3-.3.6-.4.9-.2l1.2.6c.4.2.5.6.2 1-.4.7-1.1 1.1-2 1-2.9-.4-5.8-3.1-6.1-5.7-.1-.7.3-1.2 1-1.5Z"/></svg></a>}{toast&&<div className="toast" role="status">{toast}</div>}{!supabaseConfigured&&<div className="demo-banner">PREVIEW MODE — configure Supabase before accepting real orders or customer data.</div>}</>;
}

function ProductVariantPicker({department,categoryName,sizes,ageOptions,onSizesChange,onAgeOptionsChange}){
 const dept=normalizeDept(department);
 const selectedSizes=parseUniqueList(sizes);
 const baseOptions=sizeOptionsForProduct(dept,categoryName);
 const customSizes=selectedSizes.filter(s=>!baseOptions.some(b=>b.toLowerCase()===s.toLowerCase()));
 const allSizes=[...baseOptions,...customSizes];
 const selectedAges=parseUniqueList(ageOptions);
 const toggleItem=(list,value,setter)=>{
  const exists=list.some(item=>item.toLowerCase()===value.toLowerCase());
  setter(exists?list.filter(item=>item.toLowerCase()!==value.toLowerCase()):[...list,value]);
 };
 const sizeLabel=dept==='men'
  ?(isPantsCategory(categoryName)?"Sizes (Men's Pants 28–48)":"Sizes (Men's Shirts S–XXXL)")
  :dept==='kids'?'Kids Sizes':'Sizes (Women\'s S–5XL)';
 return <div className="variant-picker">
  <div className="variant-block">
   <div className="variant-head">
    <span className="variant-label">{sizeLabel}</span>
    <span className="variant-actions">
     <button type="button" className="link" onClick={()=>onSizesChange([...baseOptions])}>Select all</button>
     <button type="button" className="link" onClick={()=>onSizesChange([])}>Clear</button>
    </span>
   </div>
   <div className="chip-group">
    {allSizes.map(sizeOption=>{
     const active=selectedSizes.some(s=>s.toLowerCase()===sizeOption.toLowerCase());
     return <button type="button" key={sizeOption} className={`chip-btn${active?' active':''}`} aria-pressed={active} onClick={()=>toggleItem(selectedSizes,sizeOption,onSizesChange)}>{sizeOption}</button>;
    })}
   </div>
   <label className="small muted">Quick size selector
    <select aria-label={sizeLabel} value="" onChange={e=>{if(e.target.value)toggleItem(selectedSizes,e.target.value,onSizesChange)}}>
     <option value="">Toggle a size…</option>
     {baseOptions.map(s=><option key={s} value={s}>{s} {selectedSizes.some(x=>x.toLowerCase()===s.toLowerCase())?'(selected)':''}</option>)}
    </select>
   </label>
  </div>
  {dept==='kids'&&<div className="variant-block">
   <div className="variant-head">
    <span className="variant-label">Kids Ages (1 Year – 15 Years)</span>
    <span className="variant-actions">
     <button type="button" className="link" onClick={()=>onAgeOptionsChange([...KIDS_AGES])}>Select all</button>
     <button type="button" className="link" onClick={()=>onAgeOptionsChange([])}>Clear</button>
    </span>
   </div>
   <div className="chip-group">
    {KIDS_AGES.map(ageOption=>{
     const active=selectedAges.some(a=>a.toLowerCase()===ageOption.toLowerCase());
     return <button type="button" key={ageOption} className={`chip-btn${active?' active':''}`} aria-pressed={active} onClick={()=>toggleItem(selectedAges,ageOption,onAgeOptionsChange)}>{ageOption}</button>;
    })}
   </div>
   <label className="small muted">Kids age dropdown
    <select aria-label="Kids Age Dropdown" value="" onChange={e=>{if(e.target.value)toggleItem(selectedAges,e.target.value,onAgeOptionsChange)}}>
     <option value="">Toggle an age…</option>
     {KIDS_AGES.map(a=><option key={a} value={a}>{a} {selectedAges.some(x=>x.toLowerCase()===a.toLowerCase())?'(selected)':''}</option>)}
    </select>
   </label>
  </div>}
 </div>;
}

function StarRatingDisplay({average=0,count=0,compact=false}){
 const numericCount=Number(count)||0;
 const numericAvg=Number(average)||0;
 if(numericCount<=0||numericAvg<=0)return null;
 const rounded=Math.round(numericAvg);
 return <div className="card-rating" aria-label={`Rated ${numericAvg.toFixed(1)} out of 5 from ${numericCount} review${numericCount===1?'':'s'}`}>
  <span className="star-rating" aria-hidden="true">
   {[1,2,3,4,5].map(star=><svg key={star} className={`star-icon ${star<=rounded?'filled':'empty'}`} viewBox="0 0 24 24"><path d="M12 2.5l2.9 6 6.6.9-4.8 4.6 1.2 6.5L12 17.3l-5.9 3.2 1.2-6.5L2.5 9.4l6.6-.9L12 2.5z"/></svg>)}
  </span>
  <span className="rating-score">{numericAvg.toFixed(1)}</span>
  <span className="rating-count">{compact?`(${numericCount})`:`(${numericCount} review${numericCount===1?'':'s'})`}</span>
 </div>;
}

function ProductReviewsSection({product,supabase,session,isLoggedIn,demoMode,notify,onGoLogin,onSummaryChanged}){
 const [reviews,setReviews]=useState([]);
 const [loading,setLoading]=useState(true);
 const [eligibility,setEligibility]=useState({eligible:false,already_reviewed:false,reason:''});
 const [ratingInput,setRatingInput]=useState(5);
 const [reviewText,setReviewText]=useState('');
 const [submitting,setSubmitting]=useState(false);
 const [editingReviewId,setEditingReviewId]=useState(null);

 const loadReviews=async()=>{
  if(!product?.id){setReviews([]);setLoading(false);return}
  if(demoMode||!supabase){
   const stored=readDemo('reviews',[]).filter(r=>r.product_id===product.id);
   setReviews(sortReviewsNewestFirst(stored));
   setEligibility({eligible:false,already_reviewed:false,reason:'Connect Supabase and complete a purchase to submit customer reviews.'});
   setLoading(false);
   return;
  }
  setLoading(true);
  try{
   const {data,error}=await supabase
    .from('product_reviews')
    .select('id,product_id,customer_id,reviewer_name,rating,review_text,approved,created_at,updated_at')
    .eq('product_id',product.id)
    .order('created_at',{ascending:false});
   if(!error){
    setReviews(sortReviewsNewestFirst(data||[]));
   }else{
    setReviews([]);
   }
   if(isLoggedIn){
    const {data:eligData,error:eligErr}=await supabase.rpc('can_customer_review_product',{p_product_id:product.id});
    if(!eligErr&&eligData){
     setEligibility(eligData);
    }else{
     setEligibility({eligible:false,already_reviewed:false,reason:'Review submission requires a completed purchase of this product.'});
    }
   }else{
    setEligibility({eligible:false,already_reviewed:false,reason:'Sign in with an account that completed a purchase of this product to write a review.'});
   }
  }catch{
   setReviews([]);
  }finally{
   setLoading(false);
  }
 };

 useEffect(()=>{
  setEditingReviewId(null);
  setReviewText('');
  setRatingInput(5);
  loadReviews();
 },[product?.id,session?.user?.id,isLoggedIn]);

 const stats=computeProductRatingStats(reviews);
 const ownReview=isLoggedIn&&session?.user?.id?reviews.find(r=>r.customer_id===session.user.id):null;

 const handleReviewSubmit=async e=>{
  e.preventDefault();
  if(submitting||!supabase)return;
  const check=validateReviewInput({rating:ratingInput,review_text:reviewText});
  if(!check.ok){notify(check.message);return}
  setSubmitting(true);
  try{
   if(editingReviewId){
    const {error}=await supabase.rpc('update_product_review',{p_review_id:editingReviewId,p_rating:check.value.rating,p_review_text:check.value.review_text});
    if(error)throw error;
    notify('Your review has been updated');
    setEditingReviewId(null);
   }else{
    const {error}=await supabase.rpc('submit_product_review',{p_product_id:product.id,p_rating:check.value.rating,p_review_text:check.value.review_text});
    if(error)throw error;
    notify('Thank you! Your review has been published.');
   }
   setReviewText('');
   setRatingInput(5);
   await loadReviews();
   onSummaryChanged?.();
  }catch(err){
   notify(err?.message||'Unable to save your review');
  }finally{
   setSubmitting(false);
  }
 };

 const handleDeleteReview=async reviewId=>{
  if(!supabase||submitting||!confirm('Delete your review for this product?'))return;
  setSubmitting(true);
  try{
   const {error}=await supabase.rpc('delete_product_review',{p_review_id:reviewId});
   if(error)throw error;
   notify('Review removed');
   setEditingReviewId(null);
   setReviewText('');
   await loadReviews();
   onSummaryChanged?.();
  }catch(err){
   notify(err?.message||'Unable to delete review');
  }finally{
   setSubmitting(false);
  }
 };

 return <section className="reviews-section" aria-label="Customer Reviews">
  <SectionTitle eyebrow="VERIFIED BUYER FEEDBACK" title="Customer Reviews"/>
  <div className="reviews-layout">
   <div className="reviews-summary-card">
    {stats.reviewCount>0?<>
     <div className="reviews-avg-row">
      <span className="reviews-avg-num">{stats.averageRating.toFixed(1)}</span>
      <div>
       <StarRatingDisplay average={stats.averageRating} count={stats.reviewCount}/>
       <small className="muted">{stats.reviewCount} verified customer review{stats.reviewCount===1?'':'s'}</small>
      </div>
     </div>
     <div className="reviews-breakdown">
      {[5,4,3,2,1].map(star=>{
       const count=stats.breakdown[star]||0;
       const pct=stats.reviewCount?Math.round((count/stats.reviewCount)*100):0;
       return <div className="breakdown-row" key={star}>
        <span>{star} ★</span>
        <div className="breakdown-track" aria-hidden="true"><div className="breakdown-fill" style={{width:`${pct}%`}}/></div>
        <span>{count}</span>
       </div>;
      })}
     </div>
    </>:<p className="muted">No customer reviews yet for this piece. Reviews appear here after verified customers receive their orders.</p>}
   </div>
   <div className="reviews-main">
    {(eligibility.eligible||editingReviewId)?<form className="form review-form-card" onSubmit={handleReviewSubmit}>
     <h3>{editingReviewId?'Update Your Review':'Write a Customer Review'}</h3>
     <div className="star-picker" role="group" aria-label="Choose star rating">
      {[1,2,3,4,5].map(star=><button type="button" key={star} className={`star-pick-btn${ratingInput===star?' active':''}`} aria-pressed={ratingInput===star} onClick={()=>setRatingInput(star)}>{star} ★</button>)}
     </div>
     <label>Your review
      <textarea minLength={3} maxLength={2000} required placeholder="Share fit, fabric, and quality details…" value={reviewText} onChange={e=>setReviewText(e.target.value)}/>
     </label>
     <div className="review-card-actions">
      <button type="submit" className="btn" disabled={submitting}>{submitting?'SAVING…':editingReviewId?'SAVE REVIEW CHANGES':'SUBMIT REVIEW'}</button>
      {editingReviewId&&<button type="button" className="link" onClick={()=>{setEditingReviewId(null);setReviewText('');setRatingInput(5)}}>Cancel edit</button>}
     </div>
    </form>:<div className="review-form-card">
     <p className="muted small">{eligibility.reason||'Only customers with a delivered purchase of this product can submit a review.'}</p>
     {!isLoggedIn&&<button type="button" className="btn btn-outline" onClick={onGoLogin}>SIGN IN TO REVIEW</button>}
    </div>}
    <div className="reviews-list">
     {loading?<p className="muted">Loading reviews…</p>:reviews.length?reviews.map(r=><article className="review-card" key={r.id}>
      <div className="review-card-head">
       <div className="review-card-meta">
        <b>{r.reviewer_name||'Verified Buyer'}</b>
        <span className="star-rating" aria-label={`${r.rating} out of 5 stars`}>
         {[1,2,3,4,5].map(star=><svg key={star} className={`star-icon ${star<=Number(r.rating)?'filled':'empty'}`} viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2.5l2.9 6 6.6.9-4.8 4.6 1.2 6.5L12 17.3l-5.9 3.2 1.2-6.5L2.5 9.4l6.6-.9L12 2.5z"/></svg>)}
        </span>
       </div>
       <small className="muted">{r.created_at?new Date(r.created_at).toLocaleDateString('en-IN',{day:'numeric',month:'short',year:'numeric'}):''}</small>
      </div>
      <p className="review-card-body">{r.review_text}</p>
      {ownReview&&ownReview.id===r.id&&!editingReviewId&&<div className="review-card-actions">
       <button type="button" className="link" onClick={()=>{setEditingReviewId(r.id);setRatingInput(Number(r.rating)||5);setReviewText(r.review_text||'')}}>Edit review</button>
       <button type="button" className="link" onClick={()=>handleDeleteReview(r.id)}>Delete review</button>
      </div>}
     </article>):null}
    </div>
   </div>
  </div>
 </section>;
}

function SectionTitle({eyebrow,title}){return <div className="section-title"><p>{eyebrow}</p><h2>{title}</h2><span>✿</span></div>}

function AccountOrders({supabase,session,notify}){
 const [rows,setRows]=useState([]);
 const [loading,setLoading]=useState(true);
 const [loadError,setLoadError]=useState('');
 const [utrByOrder,setUtrByOrder]=useState({});
 const [submittingId,setSubmittingId]=useState(null);
 const load=async()=>{
  if(!supabase||!session?.user?.id){setLoading(false);return}
  setLoading(true);
  setLoadError('');
  const runSelect = cols => supabase.from('orders')
   .select(cols)
   .eq('customer_id',session.user.id)
   .order('created_at',{ascending:false});
  const fullSelect='id,order_reference,status,subtotal,delivery_fee,total,created_at,payment_method,delivery_address,delivery_city,delivery_pincode,tracking_number,carrier,estimated_delivery,order_items(product_id,product_name,product_image_url,size,age,delivery_charge,quantity,unit_price,line_total),order_events(status,note,created_at),upi_payments(status,utr,submitted_at,admin_note),cancellation_requests(id,status,reason,admin_note,created_at),exchange_requests(id,status,reason,admin_note,created_at)';
  const compatSelect='id,order_reference,status,subtotal,delivery_fee,total,created_at,payment_method,delivery_address,delivery_city,delivery_pincode,tracking_number,carrier,estimated_delivery,order_items(product_id,product_name,product_image_url,size,quantity,unit_price,line_total),order_events(status,note,created_at),upi_payments(status,utr,submitted_at,admin_note),cancellation_requests(id,status,reason,admin_note,created_at),exchange_requests(id,status,reason,admin_note,created_at)';
  const basicSelect='id,order_reference,status,subtotal,delivery_fee,total,created_at,payment_method,delivery_address,delivery_city,delivery_pincode,tracking_number,carrier,estimated_delivery,order_items(*)';
  let res=await runSelect(fullSelect);
  if(res.error){
   const msg=String(res.error.message||'').toLowerCase();
   if(res.error.code==='42703'||res.error.code==='PGRST204'||msg.includes('does not exist')||msg.includes('schema cache')){
    res=await runSelect(compatSelect);
    if(res.error)res=await runSelect(basicSelect);
   }
  }
  setLoading(false);
  if(res.error){setLoadError(res.error.message||'Unable to load orders');notify(res.error.message)}
  else setRows(res.data||[]);
 };
 useEffect(()=>{load()},[supabase,session?.user?.id]);
 const ask=async(id,kind)=>{
  const why=prompt('Please tell us why you are requesting this '+kind+':');
  if(!why||!why.trim())return;
  const table=kind==='cancellation'?'cancellation_requests':'exchange_requests';
  const {error}=await supabase.from(table).insert({order_id:id,customer_id:session?.user?.id||null,reason:why.trim()});
  if(error)notify(error.message);
  else{notify(kind+' request submitted for admin review');await load()}
 };
 const submitOrderUtr=async(e,orderId)=>{
  e.preventDefault();
  const utr=normalizeUtr(utrByOrder[orderId]||'');
  if(!isValidUtr(utr))return notify('Enter a valid UTR or UPI transaction reference (6-50 letters, numbers or hyphens)');
  setSubmittingId(orderId);
  try{
   const {error}=await supabase.rpc('submit_upi_payment',{p_order_id:orderId,p_utr:utr});
   if(error)throw error;
   setUtrByOrder(old=>({...old,[orderId]:''}));
   notify('UTR submitted. Payment verification is pending.');
   await load();
  }catch(err){notify(err.message||'Unable to submit UTR')}finally{setSubmittingId(null)}
 };
 if(loading)return <p className="muted">Loading your orders…</p>;
 return <div className="account-orders">{loadError&&<div className="checkout-error" role="alert" style={{gridColumn:'1 / -1'}}>{loadError}</div>}{rows.map(o=>{
  const payment=firstRelated(o.upi_payments);
  const hasPendingCancel=(o.cancellation_requests||[]).some(r=>r.status==='pending');
  const hasPendingExchange=(o.exchange_requests||[]).some(r=>r.status==='pending');
  const isUpi=['upi','upi_qr'].includes(o.payment_method);
  const canSubmitUtr=isUpi&&(!payment||payment.status==='rejected');
  return <div className="account-order-card" key={o.id}>
   <b>{o.order_reference}</b><span>{o.status}</span><strong>{money(o.total)}</strong>
   <small>Placed: {new Date(o.created_at).toLocaleString()} · Subtotal: {money(o.subtotal)} · Delivery: {money(o.delivery_fee)}</small>
   <div className="order-item-list" style={{gridColumn:'1 / -1'}}>{(o.order_items||[]).map((i,idx)=><div className="order-item-chip" key={`${i.product_id||i.product_name}-${idx}`}>{productImageUrlFromSource(i.product_image_url)&&<img className="order-item-thumb" src={productImageUrlFromSource(i.product_image_url)} alt={i.product_name} onError={removeUnavailableProductImage}/>}<div className="grow"><b>{i.product_name}{formatItemVariant(i)}</b><small className="muted">Qty: {i.quantity} × {money(i.unit_price)}</small></div><b>{money(i.line_total??(Number(i.unit_price)*Number(i.quantity)))}</b></div>)}</div>
   {o.payment_method==='cash_on_delivery'?<small>Cash on Delivery</small>:o.payment_method==='pay_at_store'?<small>Pay at Store</small>:payment?.status==='verified'?<small>Payment Verified (UTR: {payment.utr})</small>:payment?.status==='rejected'?<small>Payment Rejected — submit a valid UTR after contacting the store. {payment.admin_note||''}</small>:payment?.status==='pending_verification'?<small>Payment Pending Verification (UTR: {payment.utr})</small>:<small>UPI Payment — UTR not submitted</small>}
   {canSubmitUtr&&<form className="form" style={{gridColumn:'1 / -1'}} onSubmit={e=>submitOrderUtr(e,o.id)}><label>Submit UTR / UPI Reference<input required maxLength="50" value={utrByOrder[o.id]||''} onChange={e=>setUtrByOrder(old=>({...old,[o.id]:e.target.value}))} placeholder="Enter 6-50 char UTR"/></label><button className="btn" disabled={submittingId===o.id}>{submittingId===o.id?'SUBMITTING…':'SUBMIT UTR'}</button></form>}
   {o.tracking_number&&<small>Tracking: {o.carrier||'Courier'} · {o.tracking_number}{o.estimated_delivery?` · Est: ${o.estimated_delivery}`:''}</small>}
   {(o.cancellation_requests||[]).map(r=><small key={r.id}>Cancellation: {r.status} — {r.reason}{r.admin_note?` (${r.admin_note})`:''}</small>)}
   {(o.exchange_requests||[]).map(r=><small key={r.id}>Exchange: {r.status} — {r.reason}{r.admin_note?` (${r.admin_note})`:''}</small>)}
   {['pending','confirmed','packed'].includes(o.status)&&!hasPendingCancel&&<button className="link" onClick={()=>ask(o.id,'cancellation')}>Request cancellation</button>}
   {o.status==='delivered'&&!hasPendingExchange&&<button className="link" onClick={()=>ask(o.id,'exchange')}>Request exchange</button>}
  </div>;
 })}{!rows.length&&<p className="muted">Your orders will appear here.</p>}</div>;
}

function AdminOrders({supabase,notify,onOrdersChanged}){
 const [rows,setRows]=useState([]);
 const load=async()=>{
  if(!supabase){setRows([]);return}
  const {data,error}=await supabase.from('orders').select('id,order_reference,status,subtotal,delivery_fee,total,customer_name,customer_phone,customer_email,delivery_address,delivery_city,delivery_state,delivery_pincode,customer_notes,created_at,payment_method,order_items(product_id,product_name,product_image_url,size,age,delivery_charge,quantity,unit_price,line_total),upi_payments(id,status,utr,admin_note),tracking_number,carrier,estimated_delivery').order('created_at',{ascending:false});
  if(error){notify(error.message);return}
  setRows(data||[]);
 };
 useEffect(()=>{load()},[supabase]);
 const update=async(id,status)=>{
  const {error}=await supabase.rpc('admin_update_order_status',{p_order_id:id,p_status:status});
  if(error){notify(error.message);await load();return}
  notify('Order status updated');
  if(status==='delivered'||status==='cancelled'){
   Promise.resolve().then(()=>invokeEdge('send-whatsapp-notifications',{order_id:id})).catch(()=>{});
  }
  await load();
  onOrdersChanged?.();
 };
 const paymentLabel=order=>{
  if(order.payment_method==='upi'||order.payment_method==='upi_qr'){
   const payment=firstRelated(order.upi_payments);
   if(payment?.status==='verified')return `Verified / Paid (UTR: ${payment.utr})`;
   if(payment?.status==='rejected')return `Rejected (${payment.utr})`;
   if(payment?.status==='pending_verification')return `Pending verification (UTR: ${payment.utr})`;
   return 'Awaiting UTR / payment verification';
  }
  if(order.payment_method==='cash_on_delivery')return 'Cash on delivery';
  if(order.payment_method==='pay_at_store')return 'Pay at store';
  return 'Unknown';
 };
 const reviewPayment=async(paymentRow,status)=>{
  const note=prompt(status==='verified'?'Enter the bank transaction reference verified against the store account':'Enter the payment rejection reason',paymentRow.admin_note||'');
  if(note===null)return;
  if(!note.trim()){notify('A verified bank reference or rejection reason is required');return}
  try{
   const {error}=await supabase.rpc('review_upi_payment',{p_payment_id:paymentRow.id,p_status:status,p_admin_note:note.trim()});
   if(error)throw error;
   notify(status==='verified'?'Payment marked Verified / Paid':'Payment rejected');
   await load();
  }catch(error){notify(error?.message||'Unable to update payment status')}
 };
 const recordVerifiedPayment=async order=>{
  const utr=prompt('Enter the UPI transaction reference only after verifying the payment in the store bank account.');
  if(utr===null)return;
  const cleaned=normalizeUtr(utr);
  if(!isValidUtr(cleaned)){notify('Enter a valid 6-50 character verified bank transaction reference');return}
  try{
   const {error}=await supabase.rpc('record_verified_upi_payment',{p_order_id:order.id,p_utr:cleaned});
   if(error)throw error;
   notify('Payment recorded as verified against the bank reference');
   await load();
  }catch(error){
   if(isMissingRpcError(error))notify('Manual payment RPC is not installed yet. Apply migrations 006/008 or have the customer submit their UTR so you can verify it in Payments.');
   else notify(error?.message||'Unable to record verified payment');
  }
 };
 return <div className="admin-list">{rows.map(order=>{
  const payment=firstRelated(order.upi_payments);
  const addressText=[order.delivery_address,order.delivery_city,order.delivery_state,order.delivery_pincode].filter(Boolean).join(', ');
  const itemsText=(order.order_items||[]).map(i=>`${i.product_name}${formatItemVariant(i)} × ${i.quantity} (${money(i.unit_price)})`).join(' · ');
  const seenDel=new Set();
  const productDeliveries=(order.order_items||[]).filter(i=>{
   const key=i.product_id||i.product_name;
   if(seenDel.has(key))return false;
   seenDel.add(key);
   return i.delivery_charge!==undefined&&i.delivery_charge!==null;
  }).map(i=>`${i.product_name}: ${money(i.delivery_charge)}`);
  return <div key={order.id}>
   <span>
    <b>{order.order_reference} · {order.status}</b>
    <small>{order.customer_name} · {order.customer_phone}{order.customer_email?` · ${order.customer_email}`:''}</small>
    {addressText&&<small>Address: {addressText}</small>}
    {itemsText&&<small>Items: {itemsText}</small>}
    {(order.order_items||[]).length>0&&<div className="order-item-list">{order.order_items.map((i,idx)=><div className="order-item-chip" key={`${i.product_id||i.product_name}-${idx}`}>{productImageUrlFromSource(i.product_image_url)&&<img className="order-item-thumb" src={productImageUrlFromSource(i.product_image_url)} alt={i.product_name} onError={removeUnavailableProductImage}/>}<div className="grow"><b>{i.product_name}{formatItemVariant(i)}</b><small className="muted">Qty: {i.quantity} × {money(i.unit_price)}{i.delivery_charge!=null?` · Del: ${money(i.delivery_charge)}`:''}</small></div><b>{money(i.line_total??(Number(i.unit_price)*Number(i.quantity)))}</b></div>)}</div>}
    {productDeliveries.length>0&&<small>Product delivery charges: {productDeliveries.join(' · ')}</small>}
    <small>Subtotal: {money(order.subtotal)} · Delivery total: {money(order.delivery_fee)} · Total: {money(order.total)}</small>
    <small>Payment: {paymentLabel(order)} · Placed: {new Date(order.created_at).toLocaleString()}</small>
   </span>
   <strong>{money(order.total)}</strong>
   {['upi','upi_qr'].includes(order.payment_method)&&payment?.status==='pending_verification'&&<><button type="button" className="link" onClick={()=>reviewPayment(payment,'verified')}>Verify / Paid</button><button type="button" className="link" onClick={()=>reviewPayment(payment,'rejected')}>Reject</button></>}
   {['upi','upi_qr'].includes(order.payment_method)&&(!payment||payment.status==='rejected')&&order.status!=='cancelled'&&<button type="button" className="link" onClick={()=>recordVerifiedPayment(order)}>Record verified payment</button>}
   <button type="button" className="link" onClick={async()=>{const tracking_number=prompt('Tracking number',order.tracking_number||'');if(tracking_number===null)return;const carrier=prompt('Courier / carrier',order.carrier||'');if(carrier===null)return;const estimated_delivery=prompt('Estimated delivery (YYYY-MM-DD)',order.estimated_delivery||'');if(estimated_delivery===null)return;const {error}=await supabase.from('orders').update({tracking_number,carrier,estimated_delivery:estimated_delivery||null,updated_at:new Date().toISOString()}).eq('id',order.id);if(error)notify(error.message);else{notify('Tracking details saved');load()}}}>Tracking</button>
   <select aria-label={`Order status for ${order.order_reference}`} value={order.status} disabled={order.status==='cancelled'} onChange={event=>update(order.id,event.target.value)}><option>pending</option><option>confirmed</option><option>packed</option><option>shipped</option><option>delivered</option><option>cancelled</option></select>
  </div>;
 })}{!rows.length&&<p>No orders available.</p>}</div>;
}

function AdminCustomers({supabase}){const [rows,setRows]=useState([]);const [error,setError]=useState('');useEffect(()=>{if(!supabase)return;supabase.from('profiles').select('id,full_name,phone,role,created_at').order('created_at',{ascending:false}).then(({data,error:queryError})=>{if(queryError)setError(queryError.message);else setRows(data||[])})},[supabase]);return <div className="admin-list">{error&&<p role="alert">{error}</p>}{rows.map(p=><div key={p.id}><span><b>{p.full_name||'Customer'}</b><small>{p.phone||'No phone saved'} · {p.role} · Joined {new Date(p.created_at).toLocaleDateString()}</small></span></div>)}{!error&&!rows.length&&<p>No registered customers found.</p>}</div>}

function AdminDeliveryManager({products,supabase,notify,onSaved,shipping,setShipping,isUuid,uid,money}){
 const [drafts,setDrafts]=useState({});
 const [savingId,setSavingId]=useState(null);
 const updateProductDelivery=async(product,nextChargeValue)=>{
  if(!supabase)return notify('Delivery configuration requires Supabase');
  const parsed=nextChargeValue===''||nextChargeValue===null?null:Number(nextChargeValue);
  if(parsed!==null&&(!Number.isFinite(parsed)||parsed<0))return notify('Enter a valid non-negative delivery charge');
  setSavingId(product.id);
  try{
   const {error}=await supabase.from('products').update({delivery_charge:parsed===null?null:Math.round(parsed*100)/100,delivery_charge_configured:parsed!==null,updated_at:new Date().toISOString()}).eq('id',product.id);
   if(error)throw error;
   await onSaved?.();
   notify(parsed===null?`Delivery charge deactivated for ${product.name}`:`Delivery charge updated for ${product.name}`);
  }catch(e){notify(e.message||'Unable to update delivery charge')}finally{setSavingId(null)}
 };
 return <div className="admin-list">
  <h3>Admin-Controlled Product Delivery Charges</h3>
  <p className="muted small">Configure or deactivate delivery charges per product. Delivery applies once per distinct product in checkout. Unconfigured products do not invent a default charge and cannot be ordered until configured.</p>
  {products.map(p=>{
   const configured=isDeliveryChargeConfigured(p);
   const draftVal=drafts[p.id]!==undefined?drafts[p.id]:(configured?String(p.delivery_charge):'');
   return <div key={p.id}>
    <span>
     <b>{p.name}</b>
     <small>{[p.department,p.category].filter(Boolean).join(' / ')} · Current: {configured?(Number(p.delivery_charge)===0?'Free (₹0)':money(p.delivery_charge)):'Not configured (Deactivated)'}</small>
    </span>
    <label style={{minWidth:'140px'}}>Delivery (INR)<input type="number" min="0" step="0.01" placeholder="Enter 0 or amount" value={draftVal} onChange={e=>setDrafts(old=>({...old,[p.id]:e.target.value}))}/></label>
    <button type="button" className="btn btn-outline" disabled={savingId===p.id} onClick={()=>updateProductDelivery(p,draftVal)}>{savingId===p.id?'SAVING…':'SAVE'}</button>
    {configured&&<button type="button" className="link" disabled={savingId===p.id} onClick={()=>{setDrafts(old=>({...old,[p.id]:''}));updateProductDelivery(p,null)}}>Deactivate</button>}
   </div>;
  })}
  {!products.length&&<p className="muted small">No products loaded yet.</p>}
  <h3>Legacy Delivery Methods (Reference Only)</h3>
  <form className="form" onSubmit={async e=>{e.preventDefault();const fd=new FormData(e.currentTarget);const row={name:String(fd.get('name')||'').trim(),description:String(fd.get('description')||'').trim(),price:Number(fd.get('price')),free_above:fd.get('free_above')?Number(fd.get('free_above')):null,requires_address:fd.get('requires_address')==='yes',active:true};try{if(supabase){const {data:created,error}=await supabase.from('shipping_methods').insert(row).select().single();if(error)throw error;setShipping(old=>[...old,created])}else{setShipping(old=>[...old,{...row,id:uid()}])}e.currentTarget.reset();notify('Delivery method added')}catch(err){notify(err.message)}}}><label>Method name<input name="name" required/></label><label>Description<input name="description"/></label><label>Delivery fee<input type="number" min="0" name="price" defaultValue="0"/></label><label>Free delivery above (optional)<input type="number" min="0" name="free_above"/></label><label>Address required<select name="requires_address"><option value="yes">Yes</option><option value="no">No (pickup)</option></select></label><button className="btn">ADD DELIVERY METHOD</button></form>
  {shipping.map(s=><div key={s.id||s.name}><span>{s.name}<small>{money(s.price)} · {s.requires_address===false?'Pickup':'Address required'} · {s.active===false?'Inactive':'Active'}</small></span>{supabase&&isUuid(s.id)&&<button type="button" className="link" onClick={async()=>{const {data,error}=await supabase.from('shipping_methods').update({active:s.active===false}).eq('id',s.id).select().single();if(error)notify(error.message);else{setShipping(old=>old.map(x=>x.id===s.id?data:x));notify('Delivery method updated')}}}>{s.active===false?'Activate':'Deactivate'}</button>}</div>)}
 </div>;
}

function AdminNotifications({supabase,notify}){
 const [rows,setRows]=useState([]);const [waRows,setWaRows]=useState([]);const [error,setError]=useState('');const [waError,setWaError]=useState('');const [sending,setSending]=useState(false);const [sendingWa,setSendingWa]=useState(false);
 const load=async()=>{
  if(!supabase)return;
  const [emailRes,waRes]=await Promise.all([
   supabase.from('admin_notifications').select('*').order('created_at',{ascending:false}).limit(100),
   supabase.from('whatsapp_notifications').select('*').order('created_at',{ascending:false}).limit(100)
  ]);
  if(emailRes.error)setError(emailRes.error.message);else{setError('');setRows(emailRes.data||[])}
  if(waRes.error)setWaError(waRes.error.message);else{setWaError('');setWaRows(waRes.data||[])}
 };
 useEffect(()=>{load()},[supabase]);
 const unreadCount=rows.filter(n=>!n.read_at).length;
 const markRead=async id=>{
  if(!supabase)return;
  const nowIso=new Date().toISOString();
  const {error:updError}=await supabase.from('admin_notifications').update({read_at:nowIso}).eq('id',id);
  if(updError){notify?.('Apply migration 013 to persist notification read status: '+updError.message);return}
  setRows(old=>old.map(n=>n.id===id?{...n,read_at:nowIso}:n));
 };
 const markAllRead=async()=>{
  if(!supabase)return;
  const nowIso=new Date().toISOString();
  const unreadIds=rows.filter(n=>!n.read_at).map(n=>n.id);
  if(!unreadIds.length)return;
  const {error:updError}=await supabase.from('admin_notifications').update({read_at:nowIso}).in('id',unreadIds);
  if(updError){notify?.('Apply migration 013 to persist notification read status: '+updError.message);return}
  setRows(old=>old.map(n=>({...n,read_at:n.read_at||nowIso})));
  notify?.('All notifications marked read');
 };
 const sendQueued=async()=>{
  if(!supabase)return;
  setSending(true);
  try{
   const {data,error:fnError}=await invokeEdge('send-admin-notifications',{});
   if(fnError)throw fnError;
   if(data&&data.ok===false)throw new Error(data.message||'Unable to send notifications');
   notify?.(`Processed queued email notifications (sent: ${data?.sent??0})`);
   load();
  }catch(e){notify?.(e.message||'Unable to send queued email notifications')}finally{setSending(false)}
 };
 const sendQueuedWhatsApp=async()=>{
  if(!supabase)return;
  setSendingWa(true);
  try{
   const {data,error:fnError}=await invokeEdge('send-whatsapp-notifications',{});
   if(fnError)throw fnError;
   if(data&&data.ok===false)throw new Error(data.message||'Unable to send WhatsApp notifications');
   notify?.(`Processed queued WhatsApp messages (sent: ${data?.sent??0})`);
   load();
  }catch(e){notify?.(e.message||'Unable to send queued WhatsApp messages')}finally{setSendingWa(false)}
 };
 return <div className="admin-list">
  <div className="admin-mode-switch">
   <button type="button" className="btn btn-outline" disabled={sending} onClick={sendQueued}>{sending?'SENDING EMAILS…':'SEND QUEUED EMAILS'}</button>
   <button type="button" className="btn btn-outline" disabled={sendingWa} onClick={sendQueuedWhatsApp}>{sendingWa?'SENDING WHATSAPP…':'SEND QUEUED WHATSAPP'}</button>
   {unreadCount>0&&<button type="button" className="btn btn-outline" onClick={markAllRead}>MARK ALL READ ({unreadCount})</button>}
  </div>
  <h3>WhatsApp Notifications</h3>
  {waError&&<p className="muted small" role="alert">WhatsApp log unavailable ({waError})</p>}
  {waRows.map(w=><div key={w.id}>
   <span>
    <b>{w.event_type} ({w.recipient_role}) · {w.payload?.order_reference||w.order_id}</b>
    <small>{w.recipient_phone?`To: ${w.recipient_phone} · `:''}{w.payload?.customer_name?`${w.payload.customer_name} · `:''}{w.payload?.payment_method_label||''} ({w.payload?.payment_status||''}) · Total: {money(w.payload?.total)} · {new Date(w.created_at).toLocaleString()}</small>
   </span>
   <small>{(() => {
    const st = String(w.delivery_status || w.status || 'queued').toLowerCase();
    if (st === 'delivered') return `Delivered on WhatsApp${w.provider_message_id ? ` (ID: ${w.provider_message_id})` : ''}`;
    if (st === 'read') return `Read on WhatsApp${w.provider_message_id ? ` (ID: ${w.provider_message_id})` : ''}`;
    if (w.sent_at || st === 'accepted' || st === 'sent') {
     return `Accepted by Meta API${w.provider_message_id ? ` (ID: ${w.provider_message_id})` : ''}${w.last_error ? ` · Note: ${w.last_error}` : ''}`;
    }
    if (w.last_error || st === 'failed') return `WhatsApp failed (attempt ${w.attempts || 1}): ${w.last_error || 'Delivery failed'}`;
    return `WhatsApp ${st}`;
   })()}</small>
  </div>)}
  {!waError&&!waRows.length&&<p className="muted small">No WhatsApp notifications yet.</p>}
  <h3>Email & Admin Panel Notifications {unreadCount>0?`(${unreadCount} unread)`:''}</h3>
  {error&&<p role="alert">{error}</p>}
  {rows.map(n=><div key={n.id}><span><b>{n.title} {!n.read_at&&<small className="payment-status pending">Unread</small>}</b><small>{n.body} · {new Date(n.created_at).toLocaleString()}</small></span><small>{n.sent_at?'Email sent':n.last_error?`Email failed (attempt ${n.attempts||1}): ${n.last_error}`:'Email queued'}</small>{!n.read_at&&<button type="button" className="link" onClick={()=>markRead(n.id)}>Mark read</button>}</div>)}
  {!error&&!rows.length&&<p className="muted small">No email notifications yet.</p>}
 </div>;
}

function AdminRequests({supabase,sendDecision,notify,onRequestsChanged}){
 const [rows,setRows]=useState([]);
 const load=async()=>{
  if(!supabase)return;
  const [a,b]=await Promise.all([
   supabase.from('cancellation_requests').select('*,orders(order_reference,customer_name)').order('created_at',{ascending:false}),
   supabase.from('exchange_requests').select('*,orders(order_reference,customer_name)').order('created_at',{ascending:false})
  ]);
  const error=a.error||b.error;
  if(error){notify(error.message);return}
  const merged=[...(a.data||[]).map(x=>({...x,kind:'cancellation'})),...(b.data||[]).map(x=>({...x,kind:'exchange'}))].sort((x,y)=>new Date(y.created_at)-new Date(x.created_at));
  setRows(merged);
 };
 useEffect(()=>{load()},[supabase]);
 const handleDecision=async(r,approved)=>{
  const note=prompt(approved?'Optional admin note for approval':'Optional admin note for rejection',r.admin_note||'');
  if(note===null)return;
  try{
   if(r.kind==='cancellation'){
    await sendDecision(r.id,approved,note.trim());
   }else{
    const {error}=await supabase.rpc('review_exchange_request',{p_request_id:r.id,p_approved:approved,p_admin_note:note.trim()});
    if(error)throw error;
    notify(approved?'Exchange approved':'Exchange rejected');
   }
   await load();
   onRequestsChanged?.();
  }catch(err){if(r.kind!=='cancellation')notify(err.message)}
 };
 return <div className="admin-list">{rows.map(r=><div key={`${r.kind}-${r.id}`}><span><b>{r.kind} · {r.orders?.order_reference} {r.orders?.customer_name?`(${r.orders.customer_name})`:''}</b><small>{r.reason} · {r.status}{r.admin_note?` · Note: ${r.admin_note}`:''}</small></span>{r.status==='pending'&&<><button type="button" className="link" onClick={()=>handleDecision(r,true)}>Approve</button><button type="button" className="link" onClick={()=>handleDecision(r,false)}>Reject</button></>}</div>)}{!rows.length&&<p>No customer requests yet.</p>}</div>;
}

function AdminPayments({supabase,notify,onPaymentsChanged}){
 const [rows,setRows]=useState([]);
 const [awaitingOrders,setAwaitingOrders]=useState([]);
 const load=async()=>{
  if(!supabase){setRows([]);setAwaitingOrders([]);return}
  const [pRes,oRes]=await Promise.all([
   supabase.from('upi_payments').select('*,orders(order_reference,customer_name,customer_phone,total,payment_method)').order('submitted_at',{ascending:false}),
   supabase.from('orders').select('id,order_reference,customer_name,customer_phone,total,status,payment_method,created_at,upi_payments(id)').in('payment_method',['upi','upi_qr']).neq('status','cancelled').order('created_at',{ascending:false})
  ]);
  if(pRes.error){notify(pRes.error.message);return}
  setRows(pRes.data||[]);
  if(!oRes.error){
   setAwaitingOrders((oRes.data||[]).filter(o=>!firstRelated(o.upi_payments)));
  }
 };
 useEffect(()=>{load()},[supabase]);
 const review=async(row,status)=>{
  if(!supabase){notify('Payment verification requires configured Supabase; preview payments cannot be marked Paid.');return}
  const note=prompt(status==='verified'?'Enter the bank transaction reference verified against the store account':'Enter the payment rejection reason',row.admin_note||'');
  if(note===null)return;
  if(!note.trim()){notify('A verified bank reference or rejection reason is required');return}
  try{
   const {error}=await supabase.rpc('review_upi_payment',{p_payment_id:row.id,p_status:status,p_admin_note:note.trim()});
   if(error)throw error;
   notify(status==='verified'?'Payment marked Verified / Paid':'Payment rejected');
   await load();
   onPaymentsChanged?.();
  }catch(error){notify(error?.message||'Unable to update payment status')}
 };
 const recordForOrder=async order=>{
  const utr=prompt('Enter the UPI transaction reference only after verifying the payment in the store bank account.');
  if(utr===null)return;
  const cleaned=normalizeUtr(utr);
  if(!isValidUtr(cleaned)){notify('Enter a valid 6-50 character verified bank transaction reference');return}
  try{
   const {error}=await supabase.rpc('record_verified_upi_payment',{p_order_id:order.id,p_utr:cleaned});
   if(error)throw error;
   notify('Payment recorded as verified against the bank reference');
   await load();
   onPaymentsChanged?.();
  }catch(error){
   if(isMissingRpcError(error))notify('Manual payment RPC is not installed yet. Apply migrations 006/008 or have the customer submit their UTR.');
   else notify(error?.message||'Unable to record verified payment');
  }
 };
 if(!supabase)return <div className="admin-list"><p>Payment verification requires configured Supabase. Preview payments cannot be marked Paid.</p></div>;
 return <div className="admin-list">{rows.map(payment=><div key={payment.id}><span><b>{payment.orders?.order_reference||'UPI Payment'} - {payment.orders?.customer_name||''}</b><small>{payment.orders?.customer_phone||''} - {money(payment.orders?.total||0)} - UTR: {payment.utr}</small><small>Submitted: {payment.submitted_at?new Date(payment.submitted_at).toLocaleString():''} - Status: {payment.status==='pending_verification'?'Pending Verification':payment.status==='verified'?'Verified / Paid':'Rejected'}{payment.admin_note ? ' - '+payment.admin_note : ''}</small></span>{payment.status==='pending_verification'&&<><button type="button" className="link" onClick={()=>review(payment,'verified')}>Verify / Paid</button><button type="button" className="link" onClick={()=>review(payment,'rejected')}>Reject</button></>}</div>)}{awaitingOrders.length>0&&<><h3>UPI Orders Awaiting UTR</h3>{awaitingOrders.map(order=><div key={`await-${order.id}`}><span><b>{order.order_reference} - {order.customer_name}</b><small>{order.customer_phone} - {money(order.total)} - {order.payment_method} - No UTR submitted yet</small></span><button type="button" className="link" onClick={()=>recordForOrder(order)}>Record verified payment</button></div>)}</>}{!rows.length&&!awaitingOrders.length&&<p>No UPI payment submissions yet.</p>}</div>;
}

const rootElement=document.getElementById('root');
if(!rootElement)throw new Error('Application root element is missing');
const root=import.meta.hot?.data.root||createRoot(rootElement);
if(import.meta.hot)import.meta.hot.data.root=root;
root.render(<App/>);
