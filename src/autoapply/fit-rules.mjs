/**
 * Single Source of Truth for candidate job fit rules.
 * Pure ESM (.mjs) so both TypeScript modules (candidate-fit-filter.ts,
 * discover.ts, runner.ts, harvest-*.ts) and plain Node scripts (scratch/cu-run-batch.mjs,
 * scratch/cu-cleanup.mjs) share exact identical filtering without regex drift.
 */

export const ISOLATED_TENANTS = new Set([
  'stripe', 'avoca', 'ssctech', 'paypal',
  'ao garcia agency', 'aisles & abroad', 'aisles and abroad', 'careers in travel',
  'destination knot', 'assist world', 'knight division', 'knight division tactical',
]);

export const POLLUTER_ORG_OR_URL_RE = /\b(?:spacex|apartment\s+life|vein\s+center|ao\s*garcia|aisles?\s*(?:&|and)?\s*abroad|aisle_and_abroad|careers\s*in\s*travel|destination\s*knot|assist\s*world|knight\s*division|knightdivisiontactical|invisible\s+agency|prolific\s+academic|prolificacademicltd|joveo\s*sandbox)\b|greenhouse\.io\/agency\b/i;

export const FOREIGN_COMMA_TITLE_LOCK_RE = /,\s*(?:united\s+kingdom|\buk\b|united\s+states|\busa\b|canada|germany|france|netherlands|australia|singapore|ireland|poland|spain|italy|sweden|switzerland)\b/i;

export const SENIOR_TITLE_REGEX =
  /\b(?:senior|sr\.?|staff|principal|lead|leader|leadership|tech\s+lead|team\s+lead|engineering\s+manager|manager|director|vice\s+president|\bvp\b|head\s+of|chief|cto|cio|ciso|architect|distinguished|fellow|sde\s*(?:iii|3|iv|4)|engineer\s*(?:iii|3|iv|4|v|5)|analyst\s*(?:iii|3|iv|4)|iii|iv|level\s*[45678]|expert|advisor)\b/i;

export const JUNIOR_OVERRIDE_REGEX =
  /\b(?:intern|internship|apprentice|apprenticeship|new\s+grad|graduate|fresher|trainee|entry[\s-]*level|junior|jr\.?|associate)\b/i;

export const NON_TECH_TITLE_REGEX = new RegExp(
  '\\b(' +
  'civil|structural|structures\\s+horizontal|bridge\\s+(?:design\\s+)?engineer|controls\\s+design\\s+engineer|\\bcfd\\s+engineer\\b|mechanical|electrical|hvac|piping|plumbing|sanitary|' +
  'hardware|pcb|fpga|asic|firmware|embedded|vlsi|semiconductor|chip design|logic\\s+design|gpu\\s+logic|labview|eaxle|hv\\s+safety|high\\s+voltage|\\bemc\\b|elv\\s+design|product\\s+certification|power\\s+tools|plant\\s+quality|guidewire|graduate\\s+engineer\\s+trainee|engineer\\s+trainee|semiconductor\\s+test|wafer\\s+fab|ic\\s+layout|printed\\s+circuit|outside[\\s-]*plant|protection\\s+engineer|power[\\s-]*(?:distribution|transmission)|field\\s+engineering|entwickler|' +
  'manufacturing\\s+engineer|industrial\\s+engineer|process\\s+engineer|chemical\\s+engineer|mining\\s+engineer|aerospace\\s+engineer|automotive\\s+engineer|' +
  'robotics\\s+(?:r&d\\s+)?(?:technician|engineer)|mechatronics|geotechnical|quantity\\s+surveyor|\\bcad\\b|solidworks|revit|erp\\s+consultant|civils?|\\bplc(?:\\s+automation)?\\b|product\\s+definition|master\\s+data|\\btechnician\\b|salesforce(?:\\s+developer)?|\\bai\\s+tutor\\b|\\btutor\\b|' +
  'construction|site supervisor|quality control|quality inspector|inspector|safety officer|estimator|drafter|autocad|' +
  'sales|business development|bdr|sdr|account executive|account manager|' +
  'marketing|marketer|motion\\s+graphic|artist|video\\s+(?:creator|editor|producer)|youtube\\s+producer|content\\s+creator|co-?founder|\\bcmo\\b|\\bcfo\\b|\\bcpto\\b|\\bcoo\\b|\\bcro\\b|music\\s+programmer|venture\\s+builder|founder\\s+in\\s+residence|entrepreneur\\s+in\\s+residence|growth|content|copywriter|seo|sem|social media|community manager|artworker|branding|brand\\s+designer|creative\\s+director|creative\\s+associate|creative\\s+2d|springboard|' +
  'recruiter|talent acquisition|sourcer|hr|human resources|people operations|operations manager|operations\\s+engineer|linux\\s+administrator|system(?:s)?\\s+administrator|computer\\s+operator|computer\\s+repair|maintenance\\s+programmer|webmaster|actuarial|infrastructure\\s+support|system\\s+support|trading\\s+system\\s+support|trade\\s+desk\\s+support|detection\\s*(?:&|and)\\s*response|it\\s+engineer|z\\/os|zlinux|mainframe|trust\\s*(?:&|and)\\s*edge|' +
  'security\\s+operations?\\s+analyst|\\bsoc\\s+analyst\\b|soc\\s+engineer|cyber\\s+defense\\s+analyst|' +
  'legal|compliance|counsel|paralegal|attorney|regulatory|insolvency|internal\\s+audit|client\\s+services|client\\s+assurance|security\\s+questionnaires?|\\btprm\\b|\\bgrc\\b|partnership\\s+operations|triage\\s+associate|credentialing|' +
  'clinical|nurse|physician|medical|pharmacy|therapist|healthcare|doctor|psychotherapist|physiotherapist|veterinar\\w+|bcba|behavior\\s+analyst|' +
  'finance|accountant|payroll|tax|auditor|underwriter|teller|branch manager|billing\\s+and\\s+invoicing|collector|controller|budget\\s+analyst|cost\\s+analyst|credit\\s+analyst|treasurer|structurer|fund\\s+manager|arbitrator|in\\s*-?\\s*house\\s+counsel|' +
  'supply chain|logistics|procurement|warehouse|inventory|facilities|production\\s+associate|assembler|installer|installers|maintenance|welder|electrician|plumber|janitor|cleaner|cashier|clerk|driver|mechanic|customs\\s+broker|freight\\s+forwarder|logistician|purchasing\\s+manager|' +
  'executive assistant|office manager|receptionist|concierge|volunteer|do\\s+you\\s+want\\s+to\\s+work|customer service|customer support|customer relationship executive|lecturer|instructor|teacher|professor|costing|apparel|textile|garment|fashion|merchandising|technical support|it support|desktop support|application support|support engineer|support rep|support specialist|call center|tier\\s*1|spacecraft|administration|administrative|coordinator|representative|statistician|specialist|consultant|associate\\s+director|service\\s*desk|help\\s*desk|it\\s+infrastructure|information\\s+security\\s+officer|\\bsecurity\\s+officer\\b|\\bsupervisor\\b|channel\\s+solutions?|gtm\\s+systems?|\\bgtm\\b|go[\\s-]*to[\\s-]*market|revenue\\s+operations|\\brevops\\b|professional\\s+services|support\\s+escalation|duty\\s+engineer|calibration\\s+engineer|sage\\s+x3|amazon\\s+connect|dialogflow|kajabi|virtual\\s+assistant|hydrology|geology|environmental|physical design|static timing|analog\\s+(?:and\\s+|&\\s+)?mixed\\s+signal|layout\\s+engineer|epoxy|photonic|photonics|optical\\s+engineer|wafer|cleanroom|polymer|rtl|ehs|environmental health|regional engineer|field service|field\\s+quality\\s+engineer|power platform|share\\s*point|o365|office\\s*365|service\\s*now|gainsight|hubspot|marketo|pardot|zuora|anaplan|netsuite|dynamics\\s*365|home\\s+health|registered\\s+nurse|\\brn\\b|\\brcm\\b|intake|statistical\\s+programmer|quant(?:itative)?\\s+trader|\\btrader\\b|product\\s+management|product\\s+manager|program\\s+management|program\\s+manager|project\\s+manager|project\\s+management\\s+office|\\bpmo\\b|scrum\\s+master|product\\s+owner|founding\\s+design(?:\\s+engineer|er)?|business\\s+analyst|storyline\\s+developer|instructional\\s+designer|character\\s+technical\\s+director|video\\s+game\\s+programmer|gameplay\\s+programmer|game\\s+engine\\s+programmer|physics\\s+engine\\s+programmer|sound\\s+programmer|cg\\s+artist|commissioning\\s+editor|copy\\s+editor|grant\\s+writer|architectural\\s+designer|urban\\s+designer|lighting\\s+design|fashion\\s+design|freelance\\s+ai\\s+trainer|ai\\s+trainers?(?:\\s+network|\\s+project)?|\\bai\\s+training\\b|language\\s+specialist|voice\\s+act(?:or|ing)|data\\s+annotat(?:or|ion)|linguistic|translator|transcriber|native[- ]language\\s+contributor|annotation\\s+specialist|\\.net(?:\\s+core)?|asp\\.net|c#|agent\\s+maestro|open\\s+application|general\\s+application|talent\\s+pool|talent\\s+community|talent\\s+network|always\\s+recruiting|future\\s+opportunities|speculative\\s+application' +
  ')\\b|(?:insolvency|office|sales|hr|benefits|payroll|contracts|clinical|operations)\\s+(?:administrator|associate)\\b|(?<!security\\s|it\\s|code\\s|system\\s)\\baudit\\b|(?<!software\\s|cloud\\s|system\\s|systems\\s|data\\s|solution\\s|solutions\\s|enterprise\\s|network\\s|platform\\s|ai\\s|ml\\s)\\barchitecture\\b',
  'i'
);

export const WHITELIST_SOFTWARE_TITLE_REGEX =
  /\b(?:software|backend|frontend|fullstack|full\s*stack|data\s+engineer|data\s+platform|machine\s+learning|ml\s+engineer|ai\s+engineer|distributed\s+systems|cloud\s+engineer|devops|platform\s+engineer|sre)\b/i;

export const TECH_ROLE_SIGNAL_REGEX =
  /\b(?:software|engineer|engineering|developer|programmer|\bsde\b|\bsdet\b|\bswe\b|backend|back-end|frontend|front-end|full[\s-]*stack|fullstack|data\s+scientist|data\s+engineer|data\s+analyst|analytics\s+engineer|applied\s+scientist|research\s+scientist|machine\s+learning|\bml\b|\bai\b|artificial\s+intelligence|deep\s+learning|computer\s+vision|\bllm\b|\bnlp\b|genai|gen-?ai|rag|devops|mlops|devsecops|secops|\bsre\b|site\s+reliability|platform|infrastructure|cloud|kubernetes|k8s|terraform|security|appsec|cybersecurity|infosec|pentest|\bqa\b|quality\s+assurance|test|sdet|automation|mobile|android|ios|kotlin|swift|flutter|react|next\.?js|node\.?js|typescript|javascript|python|java|golang|rust|c\+\+|database|dba|clickhouse|spark|kafka|etl|analytics|quant|quantitative|systems|linux|distributed\s+systems|robotics|forward\s+deployed|solutions?\s+architect|tech\s+lead|technical\s+lead|web\s+developer|application\s+developer|technical|technology\s+apprentice|member\s+of\s+technical\s+staff|\bmts\b|blockchain|solidity|web3)\b/i;

export const INDIA_LOCATION_REGEX =
  /\b(?:india|bengaluru|bangalore|karnataka|hyderabad|telangana|pune|mumbai|maharashtra|chennai|tamil\s+nadu|gurugram|gurgaon|haryana|noida|delhi(?:\s*[-/,]?\s*ncr)?|kolkata|ahmedabad|kochi|kerala|keralam|coimbatore|indore|jaipur|chandigarh|mohali|trivandrum|thiruvananthapuram|mysore|mysuru|vadodara|baroda|surat|nagpur|bhopal|lucknow|visakhapatnam|vizag|bhubaneswar|patna|guwahati|dehradun|udaipur|mangalore|mangaluru|nashik|rajkot|ludhiana|kanpur|madurai|varanasi|agra|vellore|jodhpur|ranchi|raipur|jamshedpur|faridabad|ghaziabad|thane|navi\s+mumbai|aurangabad|bommasandra)\b|salem\s*,\s*(?:tamil\s+nadu|tn|india)\b|,\s*(?:KA|MH|TN|TG|TS|DL|HR|UP|GJ|RJ|MP|WB|KL|AP|PB|UK|CG|JH|BR|OD|AS|GA),\s*in\s*$/i;

export const BENGALURU_REGEX = /\b(?:bengaluru|bangalore|karnataka)\b/i;

export const US_STATE_SUFFIX_RE = /(?:,|\s)(?:AL|AK|AZ|AR|CA|CO|CT|DC|DE|FL|GA|HI|IA|ID|IL|IN|KS|KY|LA|MA|MD|ME|MI|MN|MO|MS|MT|NC|ND|NE|NH|NJ|NM|NV|NY|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VA|VT|WA|WI|WV|WY)\b/;
export const FOREIGN_UPPER_TOKEN_RE = /\b(?:US|UK|GB|EU|CET|CEST|EET|ET|EST|PST|MST|CST|EDT|PDT|CDT|MDT|EMEA|LATAM|APJ|AMER|NAMER|NORAM)\b|\bU\.S\.(?=\s|$|[),:/-])/;
export const ISO_FOREIGN_SUFFIX_RE = /(?:,\s*(?:gb|uk|de|fr|nl|au|sg|ie|es|it|se|no|dk|fi|pl|cz|pt|ch|at|be|jp|kr|ph|my|id|vn|br|mx|ar|cl|co|ua|il|za|eg|tr|ro|bg|hu|lt|lv|ee|hr|si|sk|gr))(?=\s|$|,|\|)/i;
export const REMOTE_NOISE_STRIP_RE = /\b(?:remote|hybrid|onsite|on-site|flexible|global|worldwide|anywhere|work\s+from\s+home|wfh)\b/gi;

export const FOREIGN_REMOTE_GEO_LOCK_REGEX = /\b(?:(?:US|U\.S\.|USA|United\s+States|UK|Canada|EU|EMEA|LATAM|North\s+America)\s*(?:only|citizens?\s+only|residents?\s+only|shift)|us\s+shift|must\s+(?:reside|live|be\s+located|be\s+based)\s+in\s+(?:the\s+)?(?:US|U\.S\.|United\s+States|UK|Canada|Europe|EU)|remote\s*[-–—:(,\s]+(?:US|U\.S\.|USA|United\s+States|UK|GB|DE|FR|NL|CA|AU|EU|EMEA|LATAM|North\s+America)|security\s+clearance|u\.s\.\s+citizen|deutsch\s+flie(?:ß|ss)end|m\/w\/d)\b/i;

export const FOREIGN_ONLY_LOCATION_REGEX =
  /(?:\b(?:united\s+states|\busa\b|u\.s\.a\.|new\s+york|\bnyc\b|brooklyn|san\s+francisco|san\s+mateo|burlingame|foster\s+city|bay\s+area|naperville|bellevue|kirkland|cupertino|boulder|reston|herndon|mclean|arlington|bethesda|hoboken|jersey\s+city|plano|frisco|bentonville|somerville|oxnard|huntsville|alexandria|west\s+coast|east\s+coast|north\s+central(?:\s+region)?|south\s+central(?:\s+region)?|mid[- ]?atlantic|new\s+england|pacific\s+northwest|tri[- ]state|seattle|austin|boston|chicago|los\s+angeles|atlanta|denver|washington\s*d\.?c\.?|california|texas|illinois|oregon|north\s+carolina|south\s+carolina|florida|virginia|maryland|ohio|michigan|wisconsin|minnesota|missouri|indiana|kentucky|tennessee|alabama|louisiana|oklahoma|kansas|nebraska|iowa|arkansas|mississippi|nevada|utah|arizona|new\s+mexico|new\s+jersey|new\s+hampshire|connecticut|massachusetts|rhode\s+island|vermont|maine|delaware|pennsylvania|montana|wyoming|idaho|north\s+dakota|south\s+dakota|alaska|hawaii|west\s+virginia|singapore|united\s+kingdom|\buk\b|europe|london|manchester|edinburgh|germany|deutschland|berlin|munich|frankfurt|worms|homeoffice|france|paris|netherlands|amsterdam|spain|madrid|barcelona|italy|italian|bologna|milan|milano|rome|roma|turin|naples|florence|venice|poland|warsaw|krakow|wroclaw|gdansk|brno|ukraine|kyiv|romania|rum[aä]nien|bukarest|bulgaria|serbia|portugal|greece|turkey|armenia|yerevan|georgia|tbilisi|kazakhstan|almaty|egypt|nigeria|lagos|kenya|nairobi|ireland|dublin|sweden|stockholm|switzerland|schweiz|zurich|österreich|austria|canada|toronto|vancouver|montreal|winnipeg|ottawa|calgary|edmonton|waterloo|quebec|québec|halifax|mississauga|ontario|brazil|sao\s+paulo|são\s+paulo|mexico|mexico\s+city|monterrey|le[oó]n|guadalajara|argentina|buenos\s+aires|colombia|bogot[aá]|chile|santiago|australia|sydney|melbourne|new\s+zealand|japan|tokyo|osaka|south\s+korea|seoul|china|beijing|shanghai|hong\s+kong|taiwan|taipei|costa\s+rica|peru|lima|philippines|manila|quezon\s+city|vietnam|ho\s+chi\s+minh|thailand|bangkok|malaysia|kuala\s+lumpur|indonesia|jakarta|pakistan|karachi|lahore|bangladesh|dhaka|sri\s+lanka|colombo|nepal|kathmandu|israel|tel\s+aviv|uae|united\s+arab\s+emirates|dubai|abu\s+dhabi|ajman|sharjah|qatar|doha|saudi\s+arabia|bahrain|oman|jordan|lebanon|beirut|kuwait|riyadh|miami|tampa|orlando|east\s+bay|el\s+cerrito|san\s+diego|san\s+jose|palo\s+alto|mountain\s+view|menlo\s+park|redwood\s+city|santa\s+clara|sunnyvale|oakland|pasadena|irvine|portland|phoenix|charlotte|raleigh|durham|dallas|houston|salt\s+lake|minneapolis|detroit|philadelphia|pittsburgh|baltimore|st\.\s*louis|nashville|sacramento|las\s+vegas|honolulu|glasgow|bristol|leeds|birmingham|liverpool|cambridge|oxford|belfast|hamburg|cologne|stuttgart|lyon|marseille|rotterdam|utrecht|valencia|seville|porto|braga|aveiro|lisbon|athens|bucharest|sofia|belgrade|ljubljana|slovenia|estonia|tallinn|tartu|latvia|riga|lithuania|vilnius|kaunas|croatia|zagreb|hungary|budapest|czech|czechia|prague|slovakia|bratislava|vienna|belgium|brussels|senegal|dakar|denmark|copenhagen|norway|oslo|finland|helsinki|iceland|malta|cyprus|luxembourg|albania|bosnia|montenegro|north\s+macedonia|moldova|south\s+africa|morocco|tunisia|algeria|ghana|ethiopia|uganda|tanzania|zimbabwe|zambia|mauritius|rwanda|honduras|jamaica|guatemala|el\s+salvador|nicaragua|belize|panama|uruguay|paraguay|bolivia|ecuador|venezuela|dominican\s+republic|puerto\s+rico|latam|latin\s+america|south\s+america|north\s+america|central\s+america|emea|americas)\b|,\s*(?:gb|uk|us|usa|de|fr|nl|pl|se|ch|ie|au|ca|it|ee|si|ar|br|ph|my|id|vn|cz|pt|at|be|jp|kr|mx|cl|co|ua|il|za|eg|tr|ro|bg|hu|lt|lv|hr|sk|gr|sg)(?:\s|$|\|))/i;

export const PURE_REMOTE_ALLOWLIST_RE = /^(?:remote|worldwide|anywhere|global|global\s+remote|remote\s*[-–—]\s*global|fully\s+remote|100\s*%\s*remote|remote\s+first|any\s+location|multiple\s+locations|all|apac|asia(?:\s+pacific)?|work\s+from\s+home|wfh|flexible|hybrid|onsite|on-site|international|distributed|rest\s+of\s+world)(?:[\s,;|/–—·()-]+(?:remote|worldwide|anywhere|global|global\s+remote|fully\s+remote|100\s*%\s*remote|remote\s+first|any\s+location|multiple\s+locations|all|apac|asia(?:\s+pacific)?|work\s+from\s+home|wfh|flexible|hybrid|onsite|on-site|international|distributed|rest\s+of\s+world|full[\s-]*time|part[\s-]*time|contract|ok|friendly|subject\s+to\s+approval))*$/i;

export const OPEN_POOL_RE = /\b(?:agent\s+maestro|open\s+application|general\s+application|talent\s+pool|talent\s+community|talent\s+network|dev\s*talent\s*network|always\s+recruiting|future\s+opportunities|speculative\s+application|freelance\s+ai\s+trainer|ai\s+trainers?(?:\s+network|\s+project)?|ai\s+training|language\s+specialist|voice\s+act(?:or|ing)|data\s+annotat(?:or|ion))\b/i;

export const HARD_HARDWARE_OR_DOMAIN_EXCLUDE_RE = /\b(?:labview|eaxle|hv\s+(?:safety|primary|secondary|substation|switchgear|cable|engineering)|high\s+voltage|elv\s+design|gpu\s+logic|logic\s+design|asic|fpga|vlsi|wafer|cleanroom|photonic|epoxy|silicon|cpu\s+circuit|circuit\s+engineer|soc\s+power|design\s+verification|engineering\s+tools?\s*(?:&|and)\s*licens\w*|fire\s+protection|power\s+systems?|pscad|superintendent|word\s*press|drupal|wix|webflow|joomla|magento|shopify|microsoft\s+viva|adabas|pega\s+cdh|oracle\s+(?:ebs|oic|pl\/sql|integration\s+cloud)|informatica\s*(?:\(\s*mdm\s*\)|mdm)|f(?:ie|e)ld\s+service|field\s+engineer(?:ing)?|service\s+engineer|shift\s+engineer|project\s+engineer|weapons?\s+systems?\s+operator|part[\s-]*time\s+traders?|partner\s+sandbox|rsc\s+testing|transmission\s+line|road\s+load|durability\s+analysis|in\s+process\s+qa|analytical\s+qa|\bmsat\b|process\s+engineering|slp\s*&\s*security|team\s+member\s*[-–]?\s*engineering|trainer|jobad\s+test|technical\s+(?:writer|editor)|technical\s+support\s+specialist|software\s+support\s+analyst|laboratory\s*(?:&|and)\s*ot\s*systems|system(?:s)?\s+safety\s+engineer|systems?\s+engineer,\s*aircraft|controls?\s+engineer|deployment\s+strategist|customer\s+engineer|phd\s+new\s+grad|202\d\s+phd|public\s+sector|rma\s+systems|ai\s+criteria\s+test|endpoint\s+engineer\s*-\s*mac|windows\s+desktop\s+agent|firewall\s+sw|incident\s+response|implementation\s+engineer|security\s+analyst\s*-\s*tier|embedded\s+software|it\s+systems\s+engineer|system(?:s)?\s+administrator|associate\s+engineer\s*-\s*r&d|edd|kyc|aml|financial\s+crime|transaction\s+monitoring|fraud\s+analyst|\bnoc\b|virtualization\s+backup|backup\s+engineer|quality\s+assurance\s+(?:associate|officer)|audio\s+qa\s+reviewer|native\s+speakers?|business\s+solutions?\s+engineer|application\s+packaging|sfcc|salesforce\s+commerce|l[12]\s+support|technical\s+account\s+manager|pre-?sales|post-?sales|co-?founder|\bcmo\b|\bcfo\b|\bcpto\b|\bcoo\b|\bcro\b|\bgtm\b|go[\s-]*to[\s-]*market|music\s+programmer|client\s+assurance|security\s+questionnaires?|\btprm\b|\bgrc\b|credit\s+analytics|\bavp\b|assistant\s+vice\s+president)\b|^test(?:\s|$|[-–:])/i;

function hasForeignRemoteResidue(rawLocation) {
  if (!rawLocation) return false;
  if (FOREIGN_UPPER_TOKEN_RE.test(rawLocation)) return true;
  if (US_STATE_SUFFIX_RE.test(rawLocation)) return true;
  const residue = rawLocation
    .replace(REMOTE_NOISE_STRIP_RE, ' ')
    .replace(/[(),;|/\\]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!residue) return false;
  return FOREIGN_ONLY_LOCATION_REGEX.test(residue) || FOREIGN_UPPER_TOKEN_RE.test(residue);
}

/**
 * Evaluate whether a job posting matches candidate skill/level/geo criteria.
 * @param {Object} input
 * @param {string|null} [input.title]
 * @param {string|null} [input.location]
 * @param {string|null} [input.company]
 * @param {string|null} [input.url]
 * @param {string|null} [input.description]
 * @param {boolean} [input.allowSenior]
 * @param {boolean} [input.allowMismatched]
 * @param {boolean} [input.allowForeign]
 * @param {boolean} [input.allowPlainRemote]
 */
export function evaluateCandidateJobFit(input = {}) {
  const company = String(input.company || '').trim().toLowerCase();
  const hay = `${company} ${String(input.url || '')}`;
  if (ISOLATED_TENANTS.has(company) || POLLUTER_ORG_OR_URL_RE.test(hay)) {
    return {
      allowed: false,
      eligible: false,
      score: -10000,
      reasons: ['isolated_tenant'],
      reason: 'isolated_tenant',
      priorityBonus: 0,
      isBengaluru: false,
      isIndia: false,
    };
  }
  if (/\b(?:alpaca health|allara)\b/i.test(hay) && input.title && !TECH_ROLE_SIGNAL_REGEX.test(input.title)) {
    return {
      allowed: false,
      eligible: false,
      score: -9999,
      reasons: ['clinical_non_tech_polluter'],
      reason: 'clinical_non_tech_polluter',
      priorityBonus: 0,
      isBengaluru: false,
      isIndia: false,
    };
  }

  const title = String(input.title || '').trim();
  const location = String(input.location || '').trim();
  if (/[\u0400-\u04FF]/.test(`${title} ${location}`)) {
    const msg = `non_latin_cyrillic_filtered: ${title.slice(0, 80)}`;
    return {
      allowed: false,
      eligible: false,
      score: -5000,
      reasons: [msg],
      reason: 'non_latin_cyrillic_filtered',
      priorityBonus: 0,
      isBengaluru: false,
      isIndia: false,
    };
  }
  const allowSenior = Boolean(input.allowSenior);
  const allowMismatched = Boolean(input.allowMismatched);
  const allowForeign = Boolean(input.allowForeign);
  const allowPlainRemote = Boolean(input.allowPlainRemote);

  if (title && !allowMismatched) {
    const explicitSoftwareRole = /\b(?:software|backend|back[- ]end|frontend|front[- ]end|full[- ]?stack|data warehouse|data platform|machine learning|devops|cloud|platform)\s+(?:engineer|developer)\b/i.test(title);
    if (HARD_HARDWARE_OR_DOMAIN_EXCLUDE_RE.test(title) || OPEN_POOL_RE.test(title) || OPEN_POOL_RE.test(company) || /devfuturetalent/i.test(String(input.url || '')) || (NON_TECH_TITLE_REGEX.test(title) && !explicitSoftwareRole)) {
      const msg = `Disqualified non-tech role (non_tech): matched NON_TECH_TITLE_REGEX for "${title}"`;
      return {
        allowed: false,
        eligible: false,
        score: -9999,
        reasons: [msg],
        reason: msg,
        priorityBonus: 0,
        isBengaluru: false,
        isIndia: false,
      };
    }

    if (/(?:\.net(?:\s+core)?|asp\.net|\bc#)(?![a-z0-9])/i.test(title) && !/\b(?:python|java|typescript|react|node|spark|kafka|snowflake|data)\b/i.test(title)) {
      const msg = `Disqualified unbacked stack (.net/c#): "${title}"`;
      return {
        allowed: false,
        eligible: false,
        score: -9999,
        reasons: [msg],
        reason: msg,
        priorityBonus: 0,
        isBengaluru: false,
        isIndia: false,
      };
    }

    const strictJuniorOverride = /\b(?:intern|internship|apprentice|apprenticeship|new\s+grad|graduate|fresher|trainee|entry[\s-]*level|junior|jr\.?)\b/i.test(title);
    if (!allowSenior && (SENIOR_TITLE_REGEX.test(title) || /\b(?:[5-9]|1[0-5])\s*(?:\+|[-–]\s*(?:[6-9]|1[0-9])|\s+to\s+(?:[6-9]|1[0-9]))\s*(?:yrs?|years?)\b/i.test(title)) && !strictJuniorOverride) {
      const msg = `senior_title_filtered: ${title.slice(0, 80)}`;
      return {
        allowed: false,
        eligible: false,
        score: -5000,
        reasons: [msg],
        reason: msg,
        priorityBonus: 0,
        isBengaluru: false,
        isIndia: false,
      };
    }
  }

  const isBengaluru = BENGALURU_REGEX.test(location) || BENGALURU_REGEX.test(title);
  const isIndia = isBengaluru || INDIA_LOCATION_REGEX.test(location) || INDIA_LOCATION_REGEX.test(title);
  if (title && !allowMismatched && !TECH_ROLE_SIGNAL_REGEX.test(title) && !WHITELIST_SOFTWARE_TITLE_REGEX.test(title)) {
    const msg = `Disqualified role missing technical signal (no_tech_role_signal): "${title}"`;
    return {
      allowed: false,
      eligible: false,
      score: -5000,
      reasons: ['no_tech_role_signal', msg],
      reason: 'no_tech_role_signal',
      priorityBonus: 0,
      isBengaluru,
      isIndia,
    };
  }

  const hasParenForeignTitle = /\([^)]*\)/.test(title) && (FOREIGN_ONLY_LOCATION_REGEX.test(title) || FOREIGN_UPPER_TOKEN_RE.test(title) || US_STATE_SUFFIX_RE.test(title));
  const titleSuffixM = title.match(/(?:[-\u2013|]|,)\s*([^-\u2013|,]+)$/);
  const titleSuffix = titleSuffixM?.[1] ?? '';
  const hasSuffixForeignTitle = Boolean(titleSuffix && (FOREIGN_ONLY_LOCATION_REGEX.test(titleSuffix) || FOREIGN_UPPER_TOKEN_RE.test(titleSuffix) || US_STATE_SUFFIX_RE.test(titleSuffix)));
  const isForeignListed = FOREIGN_ONLY_LOCATION_REGEX.test(location) || hasForeignRemoteResidue(location) || (ISO_FOREIGN_SUFFIX_RE.test(location) && !isIndia);
  const isGlobalRemote = /\b(?:remote\s*-\s*global|global\s*remote|worldwide|anywhere|global)\b/i.test(location) && !isForeignListed;
  const isPlainRemote = allowPlainRemote && /\bremote\b/i.test(location) && !isForeignListed;

  if (!allowForeign) {
    if (FOREIGN_REMOTE_GEO_LOCK_REGEX.test(`${location} ${title} ${input.description || ''}`) || ((FOREIGN_COMMA_TITLE_LOCK_RE.test(title) || hasParenForeignTitle || hasSuffixForeignTitle) && !isIndia && !isGlobalRemote)) {
      return { allowed: false, eligible: false, score: -5000, reasons: ['foreign_geo_locked_remote'], reason: 'foreign_geo_locked_remote', priorityBonus: 0, isBengaluru, isIndia };
    }

    if (location && !isIndia && !isGlobalRemote && !isPlainRemote) {
      // Allowlist-first: unknown countries/cities (e.g. "Zanzibar, Remote") are rejected by default without blocklist whack-a-mole.
      const pureRemoteOrApac = !isForeignListed && PURE_REMOTE_ALLOWLIST_RE.test(location.trim());
      if (!pureRemoteOrApac) {
        const msg = `foreign_location_filtered: ${location.slice(0, 80)}`;
        return {
          allowed: false,
          eligible: false,
          score: -5000,
          reasons: [msg],
          reason: msg,
          priorityBonus: 0,
          isBengaluru: false,
          isIndia: false,
        };
      }
    }
  }

  let priorityBonus = 0;
  if (isBengaluru) priorityBonus += 5000;
  else if (isIndia) priorityBonus += 3500;
  else if (isGlobalRemote) priorityBonus += 160;
  else if (isPlainRemote) priorityBonus += 110;

  if (JUNIOR_OVERRIDE_REGEX.test(title) || /\b(?:sde\s*1|sde\s*-?\s*i\b|engineer\s*i\b|engineer\s*1\b|founding)/i.test(title)) {
    priorityBonus += 3000;
  } else if (TECH_ROLE_SIGNAL_REGEX.test(title)) {
    priorityBonus += 1500;
  }

  return {
    allowed: true,
    eligible: true,
    score: priorityBonus,
    reasons: [],
    priorityBonus,
    isBengaluru,
    isIndia,
  };
}
