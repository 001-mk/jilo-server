/**
 * Draft policy pages describing how this marketplace actually works (return windows by category,
 * seller payouts, COD risk holds, KYC, grievance officer…). They are inserted UNPUBLISHED and only
 * into empty drafts: the business must review them with its lawyer, replace the [bracketed]
 * placeholders and publish them in Website → Pages. Written for India: Consumer Protection
 * (E-Commerce) Rules 2020, Digital Personal Data Protection Act 2023, IT Act 2000 and the
 * Intermediary Guidelines 2021, CGST Act s.52 (TCS) and Income-tax Act s.194-O (TDS).
 */

const REVIEW_NOTE =
  '<p><em>Draft for legal review. Replace every [bracketed] item, check it against current law, then publish.</em></p>';

export const POLICY_DRAFTS: { slug: string; title: string; seoTitle: string; seoDescription: string; body: string }[] = [
  {
    slug: 'terms-and-conditions',
    title: 'Terms of use',
    seoTitle: 'Terms of use',
    seoDescription: 'The rules for using our marketplace: accounts, orders, payments, sellers, reviews and your rights.',
    body: `${REVIEW_NOTE}
<p>Last updated: [date]</p>
<p>These terms apply when you browse, create an account or buy on this website and app (the "Marketplace"), operated by [Company legal name], [registered address] ("we", "us"). By using the Marketplace you agree to them.</p>
<h2>1. What we are</h2>
<p>The Marketplace is an online marketplace: independent sellers list and sell their own products, and we provide the platform, payments and support. Unless a listing says it is sold by us, the seller named on the product page is the seller of that product and is responsible for it. Seller details (name, address, rating and KYC status) are shown on every product page and shop page.</p>
<h2>2. Your account</h2>
<ul>
<li>You must be at least 18, or use the Marketplace with a parent or guardian's consent and supervision.</li>
<li>Keep your password and one-time codes private. You are responsible for activity on your account; tell us at once if you think it has been misused.</li>
<li>Give accurate details. We may suspend accounts used for fraud, abuse, fake reviews, or repeated misuse of returns or cash on delivery.</li>
</ul>
<h2>3. Prices, offers and orders</h2>
<ul>
<li>Prices are in Indian rupees and include GST unless stated. The total, delivery charges, discounts and taxes are shown before you pay.</li>
<li>Placing an order is an offer to buy. The order is accepted when the seller confirms it. If a product becomes unavailable or a price was clearly wrong, the order may be cancelled and any payment refunded in full.</li>
<li>An order with products from several sellers is split into one package per seller. Each package is shipped, tracked, cancelled and returned on its own.</li>
<li>Coupons and points follow their stated conditions. When a coupon covers several sellers, the discount is shared between their packages in proportion to their value, and is adjusted if part of the order is cancelled or returned.</li>
</ul>
<h2>4. Payments</h2>
<ul>
<li>Online payments are processed by our payment partner; we never see or store your full card details.</li>
<li>An online order that is not paid within [30] minutes is cancelled automatically and its stock released.</li>
<li>Cash on delivery (COD) may be limited by order value, location or account history. To prevent fraud, some COD orders are reviewed before they are sent to the seller; if we cannot verify an order we will cancel it and tell you why.</li>
<li>If you are charged twice for the same order, the extra payment is refunded automatically.</li>
</ul>
<h2>5. Delivery, cancellation and returns</h2>
<p>These are covered by our <a href="/shipping-policy">Shipping policy</a>, <a href="/cancellation-policy">Cancellation policy</a> and <a href="/return-refund-policy">Return and refund policy</a>, which form part of these terms.</p>
<h2>6. Reviews, questions and content you post</h2>
<ul>
<li>Reviews must be honest and about your own experience. Do not post content that is false, abusive, hateful, sexual, infringing, or that contains personal information.</li>
<li>We screen reviews and questions, automatically and by people, and may hide content that breaks these rules. We do not remove genuine negative reviews.</li>
<li>You give us a non-exclusive licence to show content you post on the Marketplace.</li>
</ul>
<h2>7. Reporting a problem with a listing</h2>
<p>Use <strong>Report this product</strong> on any listing you believe is counterfeit, unsafe, prohibited, expired or misleading. We review every report and may remove the listing.</p>
<h2>8. AI features</h2>
<p>Some features (smart search, the shopping assistant, comparisons and review summaries) use artificial intelligence. They are based on the Marketplace's own product data and may make mistakes; always check the product page, price and seller before you buy. Do not share passwords, card numbers or other sensitive information in the assistant.</p>
<h2>9. What you must not do</h2>
<ul>
<li>Break the law, infringe others' rights, or buy products for unlawful resale.</li>
<li>Scrape, overload, probe or interfere with the Marketplace or its security.</li>
<li>Abuse returns, refunds, chargebacks, coupons or referral rewards.</li>
</ul>
<h2>10. Liability</h2>
<p>The seller is responsible for the product, its description, quality, safety and warranty. To the extent the law allows, we are not liable for indirect or consequential losses. Nothing in these terms limits your rights as a consumer under Indian law.</p>
<h2>11. Complaints and grievance officer</h2>
<p>Contact support from <a href="/my-profile/support">Help &amp; support</a>. If you are not satisfied, write to our Grievance Officer, whose name and contact details are shown in the website footer. We acknowledge complaints within 48 hours and aim to resolve them within one month.</p>
<h2>12. Changes and governing law</h2>
<p>We may update these terms; the date above shows the latest version. These terms are governed by the laws of India, and the courts at [city] have jurisdiction, subject to your right to approach a consumer commission.</p>`,
  },
  {
    slug: 'privacy-policy',
    title: 'Privacy policy',
    seoTitle: 'Privacy policy',
    seoDescription: 'What personal data we collect, why, who we share it with, how long we keep it and your rights.',
    body: `${REVIEW_NOTE}
<p>Last updated: [date]</p>
<p>[Company legal name] ("we") is the data fiduciary for personal data processed on this Marketplace, under the Digital Personal Data Protection Act, 2023 and other applicable law. This policy explains what we collect and why.</p>
<h2>1. What we collect</h2>
<ul>
<li><strong>Account:</strong> name, email, mobile number, password (stored only as a secure hash), and two-factor settings.</li>
<li><strong>Orders:</strong> delivery addresses, items, payments and refunds, returns, support tickets and the photos you upload with them.</li>
<li><strong>Payments:</strong> our payment partner processes card, UPI and bank details; we receive only a payment reference and status.</li>
<li><strong>Usage and device:</strong> IP address, browser, pages viewed, searches, cart and wishlist, and security logs.</li>
<li><strong>Sellers:</strong> business details, PAN, GSTIN, identity and address proof, bank account, and agreement acceptance records.</li>
</ul>
<h2>2. Why we use it</h2>
<ul>
<li>To create your account, take payment, deliver orders, process returns and refunds, and give support.</li>
<li>To prevent fraud and abuse: for example, we score each order for risk using signals such as account age, order value and repeated failed payments, and may review high-risk cash-on-delivery orders.</li>
<li>To meet legal duties, such as tax invoices, GST and income-tax reporting, and responding to lawful requests.</li>
<li>To improve the Marketplace and, with your consent where required, to send offers. You can unsubscribe from marketing at any time.</li>
</ul>
<h2>3. Who we share it with</h2>
<ul>
<li><strong>Sellers</strong> receive what they need to fulfil your order (name, delivery address, items). Your email address is not shared with sellers.</li>
<li><strong>Service providers</strong> acting for us: payment processing, couriers and delivery riders, email and SMS delivery, cloud hosting, storage, content delivery and security, and AI processing for the shopping assistant and smart search.</li>
<li><strong>Authorities</strong> when the law requires it.</li>
</ul>
<p>We do not sell your personal data.</p>
<h2>4. AI features</h2>
<p>When you use smart search or the assistant, your message and relevant product data are sent to our AI provider to produce an answer. We record which feature was used and its cost, not the text of your conversation. Please do not include sensitive personal information in your messages.</p>
<h2>5. Cookies</h2>
<p>We use essential cookies to keep you signed in and protect forms from misuse. These cannot be switched off. [Describe any analytics or advertising cookies and how to opt out, or state that none are used.]</p>
<h2>6. How long we keep it</h2>
<p>Account data is kept while your account is active. Order, invoice and tax records are kept for the period tax law requires (generally eight years). Security logs are kept for [180 days]. Seller KYC documents are kept for the life of the seller account plus the period the law requires.</p>
<h2>7. Security</h2>
<p>Passwords are hashed, sessions use secure HTTP-only cookies, payments are tokenised by our payment partner, and seller documents are stored privately and shown only to authorised staff.</p>
<h2>8. Your rights</h2>
<p>You may ask to access, correct or erase your personal data, withdraw consent, and nominate someone to act for you. Some data must be kept to meet legal duties (for example tax invoices). Make a request from <a href="/my-profile/support">Help &amp; support</a> or write to our Grievance Officer (details in the footer). You may also complain to the Data Protection Board of India.</p>
<h2>9. Children</h2>
<p>The Marketplace is not intended for children under 18 without a parent or guardian's verifiable consent.</p>
<h2>10. Contact</h2>
<p>[Grievance Officer name], [email], [address]. We respond within the time the law requires.</p>`,
  },
  {
    slug: 'return-policy',
    title: 'Return and refund policy',
    seoTitle: 'Returns and refunds',
    seoDescription: 'How to return a product, return windows by category, replacements, reverse pickup and refund timelines.',
    body: `${REVIEW_NOTE}
<h2>1. Return windows</h2>
<p>Each category has its own return window, shown on the product page before you buy. For example, fresh food may have a 24-hour window or none, while most other products have [7] days from delivery. Products marked <strong>Not returnable</strong> cannot be returned, except when they arrive damaged, defective, wrong or missing.</p>
<h2>2. How to return</h2>
<ol>
<li>Go to <strong>My orders</strong>, choose the package and select <strong>Return</strong>.</li>
<li>Choose the items and the reason, and add photos. Photos are required for damaged, defective or wrong items.</li>
<li>Choose a refund or, where the category allows it, a replacement.</li>
<li>The seller or our team reviews the request, usually within 48 hours. If it is approved, a reverse pickup is arranged or you are told where to send the item.</li>
</ol>
<h2>3. Condition of returned items</h2>
<p>Return items unused, with tags, original packaging and accessories. Items are inspected when they reach the seller. If an item comes back used or damaged by misuse, the return may be rejected and the item sent back to you.</p>
<h2>4. Who pays</h2>
<ul>
<li><strong>Damaged, defective, expired, wrong or missing items:</strong> full refund or replacement, at no cost to you.</li>
<li><strong>Change of mind</strong> (wrong size, no longer needed), where the category allows it: refund of the item price, less any return fee shown before you confirm.</li>
<li><strong>Damage in transit:</strong> full refund; we deal with the courier.</li>
</ul>
<h2>5. Refunds</h2>
<ul>
<li>Refunds are for the returned items only: their price, less their share of any coupon, plus delivery charges if the whole package is returned because of a seller error.</li>
<li>Online payments are refunded to the original payment method. Banks usually take 5–7 working days to credit the refund.</li>
<li>Cash-on-delivery orders are refunded to a bank account or UPI ID you give us.</li>
<li>Points used on the order are returned to your account.</li>
</ul>
<h2>6. Replacements</h2>
<p>A replacement is sent as a new package at no charge. If the replacement is out of stock, you receive a refund instead.</p>
<h2>7. Disputes</h2>
<p>If you disagree with a decision, reply on the return or open a ticket in <a href="/my-profile/support">Help &amp; support</a>. Our team reviews the evidence from you, the seller and the courier. You can also contact the Grievance Officer named in the footer.</p>`,
  },
  {
    slug: 'cancellation-policy',
    title: 'Cancellation policy',
    seoTitle: 'Order cancellation policy',
    seoDescription: 'When and how you can cancel an order, cancellations by sellers or the marketplace, and refunds.',
    body: `${REVIEW_NOTE}
<h2>1. Cancelling your order</h2>
<ul>
<li>You can cancel a package free of charge from <strong>My orders</strong> until it has been shipped.</li>
<li>An order with products from several sellers is split into packages, so you can cancel one seller's package and keep the rest.</li>
<li>Once a package has been shipped it cannot be cancelled; refuse delivery or request a return instead, under our <a href="/return-refund-policy">Return policy</a>.</li>
</ul>
<h2>2. Cancellation by a seller or by us</h2>
<p>A seller may cancel a package if the product is out of stock or cannot be delivered to your address. We may cancel an order that could not be verified, for example a high-risk cash-on-delivery order, or one with an obvious pricing error. You are always told why.</p>
<h2>3. Unpaid orders</h2>
<p>If an online payment is not completed within [30] minutes, the order is cancelled automatically. If money was deducted, it is refunded automatically.</p>
<h2>4. Refunds after cancellation</h2>
<p>Online payments for cancelled packages are refunded to the original payment method straight away; banks usually take 5–7 working days to credit them. Coupon discounts are recalculated for the packages you keep. Cash-on-delivery orders cancelled before delivery have nothing to refund.</p>`,
  },
  {
    slug: 'shipping-policy',
    title: 'Shipping and delivery policy',
    seoTitle: 'Shipping and delivery',
    seoDescription: 'Delivery areas, dispatch times, packages from several sellers, tracking, local delivery and address changes.',
    body: `${REVIEW_NOTE}
<h2>1. Where we deliver</h2>
<p>Enter your pincode on a product page to check delivery and the expected date. Some products (such as fresh food) are <strong>local delivery only</strong> and are available only within the seller's delivery area.</p>
<h2>2. Dispatch and delivery times</h2>
<ul>
<li>Sellers confirm orders within [24] hours and ship within [48] hours of confirmation, unless the product page says otherwise.</li>
<li>Delivery usually takes [2–7] working days after dispatch, depending on your location. The expected date is shown at checkout.</li>
<li>Products from different sellers arrive as separate packages, each with its own tracking.</li>
</ul>
<h2>3. Delivery charges</h2>
<p>Any delivery charge is shown at checkout before you pay. [Describe free-delivery thresholds, if any.]</p>
<h2>4. Tracking</h2>
<p>Track each package from <strong>My orders</strong>. You are notified when it ships and when it is out for delivery.</p>
<h2>5. Local delivery</h2>
<p>Local packages are delivered by the seller's or our riders. You receive a 6-digit delivery code; share it with the rider only when you receive the package.</p>
<h2>6. Changing the address</h2>
<p>You can change the delivery address on the order page until any package has shipped.</p>
<h2>7. Failed or delayed delivery</h2>
<p>If a delivery cannot be completed after [3] attempts, the package returns to the seller and any online payment is refunded. If a package is late, lost or arrives damaged, contact us from the order page and we will resolve it with the seller and courier.</p>`,
  },
  {
    slug: 'seller-policy',
    title: 'Seller policy',
    seoTitle: 'Seller policy',
    seoDescription: 'Rules for selling on our marketplace: onboarding, KYC, listings, fulfilment, returns, payouts, fees and suspensions.',
    body: `${REVIEW_NOTE}
<p>This policy applies to every seller on the Marketplace and is part of the Seller Agreement each store owner accepts in Seller Hub. If they conflict, the Seller Agreement prevails.</p>
<h2>1. Joining and KYC</h2>
<ul>
<li>Apply in Seller Hub with your business details. Your store goes live after approval.</li>
<li>Required documents: PAN, the owner's identity proof and bank account proof. Provide your GSTIN where GST registration is required by law, and your FSSAI licence for food. Documents are stored privately and seen only by authorised staff.</li>
<li>Your store name and pickup address can be changed only through a request in Seller Hub, so that customers and couriers are never misled.</li>
</ul>
<h2>2. Listings</h2>
<ul>
<li>List only products you are legally allowed to sell and have in stock. Titles, photos, specifications, MRP, expiry dates and warranty must be accurate.</li>
<li>Choose the category, subcategory and brand from the marketplace lists, or request a new one. Restricted brands require proof that you are authorised to sell them.</li>
<li>The customer price may never exceed the MRP. Each listing shows the GST rate you choose from the permitted rates.</li>
<li>Listings are reviewed before going live. We may reject, edit or remove listings that are prohibited (see the <a href="/pages/prohibited-items">Prohibited items list</a>), misleading, duplicated or reported by customers.</li>
</ul>
<h2>3. Fees</h2>
<p>We charge a commission or markup set by category, by seller or by product, as shown in Seller Hub before you list. The rule in force when an order is placed applies to that order, even if it changes later. [Describe any subscription, advertising or payment-processing fees.]</p>
<h2>4. Fulfilment</h2>
<ul>
<li>Confirm orders within [24] hours and ship within [48] hours. Late orders are escalated and affect your performance score.</li>
<li>Pack securely and use the shipping label generated in Seller Hub. For local delivery, packages are marked delivered only with the customer's delivery code.</li>
<li>Use holiday mode when you cannot fulfil orders.</li>
</ul>
<h2>5. Returns and disputes</h2>
<p>You must honour the return window and rules of each category. Who pays for a return depends on the reason: you bear the cost of defective, wrong, expired or missing items; returns caused by the courier or by us are compensated in full. Customer evidence is reviewed by our team, whose decision is final within the Marketplace, without affecting your legal rights.</p>
<h2>6. Payouts and taxes</h2>
<ul>
<li>Your earnings for a package become payable [7] days after delivery, net of fees, refunds, adjustments and taxes withheld.</li>
<li>We collect TCS under section 52 of the CGST Act and deduct TDS under section 194-O of the Income-tax Act where applicable, and report them so that you can claim credit.</li>
<li>Payouts go only to the verified bank account on file. Large payouts are approved by two finance staff members.</li>
<li>If a refund, chargeback or penalty is due after you have been paid, it is deducted from your next payouts.</li>
</ul>
<h2>7. Customer data</h2>
<p>Use customer details only to fulfil the order. Do not contact customers outside the Marketplace, market to them, or keep their data longer than needed. Breaches may lead to immediate suspension.</p>
<h2>8. Performance, penalties and suspension</h2>
<p>We monitor cancellation, late-dispatch, return and complaint rates, and customer ratings. Serious or repeated breaches can lead to warnings, listing removal, penalties, payout holds or suspension. A suspended store can still sign in, complete existing orders and returns, and appeal from Seller Hub. Its products are hidden from new customers.</p>
<h2>9. Closing your store</h2>
<p>You can request closure in Seller Hub once you have no open orders or returns and your balance is settled.</p>`,
  },
  {
    slug: 'prohibited-items',
    title: 'Prohibited and restricted items',
    seoTitle: 'Prohibited and restricted items',
    seoDescription: 'Products that may not be sold on our marketplace, and products that need extra approval.',
    body: `${REVIEW_NOTE}
<h2>Never allowed</h2>
<ul>
<li>Counterfeit, replica or "first copy" goods, and anything that infringes a trademark, copyright or patent.</li>
<li>Weapons, ammunition and explosives; fireworks [unless licensed].</li>
<li>Narcotics, psychotropic substances and drug paraphernalia; prescription-only medicines.</li>
<li>Tobacco and e-cigarettes, and alcohol [unless permitted and licensed].</li>
<li>Wildlife products, ivory and protected species.</li>
<li>Stolen goods, and government IDs, currency or official uniforms.</li>
<li>Adult content, and products that promote hatred, violence or discrimination.</li>
<li>Recalled, expired or unsafe products, and products without the mandatory BIS or ISI certification.</li>
<li>Personal data, hacking tools, and accounts or services that break other platforms' terms.</li>
</ul>
<h2>Allowed only with approval</h2>
<ul>
<li>Food and supplements: valid FSSAI licence; correct batch and expiry dates.</li>
<li>Restricted brands: proof of authorisation from the brand owner or distributor.</li>
<li>Cosmetics, electrical goods and toys: the required certifications and labels.</li>
<li>Second-hand or refurbished goods: clearly labelled, with the condition described.</li>
</ul>
<p>Listings that break these rules are removed, and the seller may be suspended. Customers can report a listing with <strong>Report this product</strong>.</p>`,
  },
];
