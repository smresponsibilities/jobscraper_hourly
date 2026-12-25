export interface CandidateFitInput {
  title?: string | null;
  location?: string | null;
  company?: string | null;
  url?: string | null;
  description?: string | null;
  id?: string;
  ats?: string;
  isHourlyFresh?: boolean;
}

export interface CandidateFitResult {
  allowed: boolean;
  eligible: boolean;
  score: number;
  reasons: string[];
  reason?: string;
  priorityBonus: number;
  isBengaluru: boolean;
  isIndia: boolean;
}

const ISOLATED_TENANTS = new Set([
  'stripe', 'avoca', 'ssctech', 'paypal',
  'ao garcia agency', 'aisles & abroad', 'aisles and abroad', 'careers in travel',
  'destination knot', 'assist world', 'knight division', 'knight division tactical',
]);

const POLLUTER_ORG_OR_URL_RE = /\b(?:spacex|apartment\s+life|vein\s+center|ao\s*garcia|aisles?\s*(?:&|and)?\s*abroad|aisle_and_abroad|careers\s*in\s*travel|destination\s*knot|assist\s*world|knight\s*division|knightdivisiontactical|invisible\s+agency|prolific\s+academic|prolificacademicltd|dev\s*talent\s*network|devfuturetalent)\b|greenhouse\.io\/agency\b/i;

const FOREIGN_COMMA_TITLE_LOCK_RE = /,\s*(?:united\s+kingdom|\buk\b|united\s+states|\busa\b|canada|germany|france|netherlands|australia|singapore|ireland|poland|spain|italy|sweden|switzerland)\b/i;

const SENIOR_TITLE_REGEX =
  /\b(?:senior|sr\.?|staff|principal|lead|leader|leadership|tech\s+lead|team\s+lead|engineering\s+manager|manager|director|vice\s+president|\bvp\b|head\s+of|chief|cto|cio|ciso|architect|distinguished|fellow|sde\s*(?:iii|3|iv|4)|engineer\s*(?:iii|3|iv|4|v|5)|level\s*[45678]|expert|advisor)\b/i;

const JUNIOR_OVERRIDE_REGEX =
  /\b(?:intern|internship|apprentice|apprenticeship|new\s+grad|graduate|fresher|trainee|entry[\s-]*level|junior|jr\.?|associate)\b/i;

export const NON_TECH_TITLE_REGEX = new RegExp(
  '\\b(' +
  // Physical / Infrastructure / Construction / Non-software engineering domains
  'civil|structural|structures\\s+horizontal|bridge\\s+engineer|bridges|mechanical|electrical|hvac|piping|plumbing|sanitary|' +
  'hardware|pcb|fpga|asic|firmware|embedded|vlsi|semiconductor|chip design|logic\\s+design|gpu\\s+logic|labview|eaxle|hv\\s+safety|high\\s+voltage|\\bemc\\b|elv\\s+design|product\\s+certification|power\\s+tools|plant\\s+quality|guidewire|graduate\\s+engineer\\s+trainee|' +
  'manufacturing\\s+engineer|industrial\\s+engineer|process\\s+engineer|chemical\\s+engineer|mining\\s+engineer|aerospace\\s+engineer|automotive\\s+engineer|robotics\\s+engineer|mechatronics|geotechnical|quantity\\s+surveyor|\\bcad\\b|solidworks|revit|erp\\s+consultant|' +
  'construction|site supervisor|quality control|quality inspector|inspector|safety officer|estimator|drafter|autocad|' +
  // Sales / Marketing / Growth
  'sales|business development|bdr|sdr|account executive|account manager|' +
  'marketing|growth|content|copywriter|seo|sem|social media|community manager|' +
  // People / HR / Recruiting / Operations
  'recruiter|talent acquisition|sourcer|hr|human resources|people operations|operations manager|operations\\s+engineer|linux\\s+administrator|actuarial|infrastructure\\s+support|system\\s+support|trading\\s+system\\s+support|trade\\s+desk\\s+support|detection\\s*(?:&|and)\\s*response|it\\s+engineer|z\\/os|zlinux|mainframe|trust\\s*(?:&|and)\\s*edge|' +
  'legal|compliance|counsel|paralegal|attorney|regulatory|' +
  'clinical|nurse|physician|medical|pharmacy|therapist|healthcare|doctor|' +
  'finance|accountant|payroll|tax|auditor|underwriter|teller|branch manager|' +
  'supply chain|logistics|procurement|warehouse|inventory|facilities|' +
  'executive assistant|office manager|receptionist|customer service|customer support|customer relationship executive|lecturer|instructor|teacher|professor|costing|apparel|textile|garment|fashion|merchandising|technical support|it support|desktop support|application support|support engineer|support rep|support specialist|call center|service\\s*desk|help\\s*desk|it\\s+infrastructure|information\\s+security\\s+officer|\\bsecurity\\s+officer\\b|channel\\s+solutions?|gtm\\s+systems?|revenue\\s+operations|\\brevops\\b|professional\\s+services|support\\s+escalation|duty\\s+engineer|calibration\\s+engineer|sage\\s+x3|amazon\\s+connect|dialogflow|hydrology|geology|environmental|physical design|static timing|analog\\s+(?:and\\s+|&\\s+)?mixed\\s+signal|layout\\s+engineer|epoxy|photonic|photonics|optical\\s+engineer|wafer|cleanroom|polymer|rtl|ehs|environmental health|regional engineer|field service|field\\s+quality\\s+engineer|power platform|sharepoint|service\\s*now|gainsight|hubspot|marketo|pardot|zuora|anaplan|netsuite|dynamics\\s*365|home\\s+health|registered\\s+nurse|\\brn\\b|\\brcm\\b|intake|statistical\\s+programmer|quant(?:itative)?\\s+trader|\\btrader\\b|product\\s+management|product\\s+manager|program\\s+management|program\\s+manager|project\\s+manager|project\\s+management\\s+office|\\bpmo\\b|scrum\\s+master|product\\s+owner|founding\\s+design(?:\\s+engineer|er)?|business\\s+analyst|storyline\\s+developer|instructional\\s+designer|freelance\\s+ai\\s+trainer|ai\\s+trainers?(?:\\s+network|\\s+project)?|\\bai\\s+training\\b|language\\s+specialist|voice\\s+act(?:or|ing)|data\\s+annotat(?:or|ion)|linguistic|translator|transcriber|native[- ]language\\s+contributor|annotation\\s+specialist|\\.net(?:\\s+core)?|asp\\.net|c#|agent\\s+maestro|open\\s+application|general\\s+application|talent\\s+pool|talent\\s+community|talent\\s+network|always\\s+recruiting|future\\s+opportunities|speculative\\s+application' +
  ')\\b',
  'i'
);

export const WHITELIST_SOFTWARE_TITLE_REGEX =
  /\b(?:software|backend|frontend|fullstack|full\s*stack|data\s+engineer|data\s+platform|machine\s+learning|ml\s+engineer|ai\s+engineer|distributed\s+systems|cloud\s+engineer|devops|platform\s+engineer|sre)\b/i;

const TECH_ROLE_SIGNAL_REGEX =
  /\b(?:software|engineer|engineering|developer|programmer|\bsde\b|\bsdet\b|\bswe\b|backend|back-end|frontend|front-end|full[\s-]*stack|fullstack|data\s+scientist|data\s+engineer|data\s+analyst|analytics\s+engineer|applied\s+scientist|research\s+scientist|machine\s+learning|\bml\b|\bai\b|artificial\s+intelligence|deep\s+learning|computer\s+vision|\bllm\b|\bnlp\b|genai|gen-?ai|rag|devops|mlops|devsecops|secops|\bsre\b|site\s+reliability|platform|infrastructure|cloud|kubernetes|k8s|terraform|security|appsec|cybersecurity|infosec|pentest|\bqa\b|quality\s+assurance|test|sdet|automation|mobile|android|ios|kotlin|swift|flutter|react|next\.?js|node\.?js|typescript|javascript|python|java|golang|rust|c\+\+|database|dba|sysadmin|clickhouse|spark|kafka|etl|analytics|quant|quantitative|systems|linux|distributed\s+systems|firmware|embedded|robotics|forward\s+deployed|solutions?\s+architect|tech\s+lead|technical\s+lead|web\s+developer|application\s+developer|technical|technology\s+apprentice|member\s+of\s+technical\s+staff|\bmts\b|blockchain|solidity|web3|r&d)\b/i;

const INDIA_LOCATION_REGEX =
  /\b(?:india|bengaluru|bangalore|karnataka|hyderabad|telangana|pune|mumbai|maharashtra|chennai|tamil\s+nadu|gurugram|gurgaon|haryana|noida|delhi(?:\s*[-/,]?\s*ncr)?|kolkata|ahmedabad|kochi|kerala|coimbatore|indore|jaipur|chandigarh|mohali|trivandrum|thiruvananthapuram)\b/i;

const BENGALURU_REGEX = /\b(?:bengaluru|bangalore|karnataka)\b/i;

const FOREIGN_UPPER_TOKEN_RE = /\b(?:US|UK|GB|EU|CET|CEST|EET|EST|PST|MST|CST|EDT|PDT|CDT|MDT|EMEA|LATAM|APJ|AMER|NAMER|NORAM)\b|\bU\.S\.(?=\s|$|[),:/-])/i;
const REMOTE_NOISE_STRIP_RE = /\b(?:remote|hybrid|onsite|on-site|flexible|global|worldwide|anywhere|work\s+from\s+home|wfh)\b/gi;

const FOREIGN_REMOTE_GEO_LOCK_REGEX = /\b(?:(?:US|U\.S\.|USA|United\s+States|UK|Canada|EU|EMEA|LATAM|North\s+America)\s*(?:only|citizens?\s+only|residents?\s+only)|must\s+(?:reside|live|be\s+located|be\s+based)\s+in\s+(?:the\s+)?(?:US|U\.S\.|United\s+States|UK|Canada|Europe|EU)|remote\s*[-–—:(,\s]+(?:US|U\.S\.|USA|United\s+States|UK|GB|DE|FR|NL|CA|AU|EU|EMEA|LATAM|North\s+America))\b/i;

const FOREIGN_ONLY_LOCATION_REGEX =
  /(?:\b(?:united\s+states|\busa\b|u\.s\.a\.|new\s+york|\bnyc\b|san\s+francisco|bay\s+area|north\s+central(?:\s+region)?|south\s+central(?:\s+region)?|mid[- ]?atlantic|new\s+england|pacific\s+northwest|tri[- ]state|seattle|austin|boston|chicago|los\s+angeles|atlanta|denver|washington\s*d\.?c\.?|california|texas|united\s+kingdom|\buk\b|london|manchester|edinburgh|germany|berlin|munich|frankfurt|france|paris|netherlands|amsterdam|spain|madrid|barcelona|italy|italian|bologna|milan|milano|rome|roma|turin|naples|florence|venice|poland|warsaw|krakow|ukraine|kyiv|romania|bulgaria|serbia|portugal|greece|turkey|egypt|nigeria|kenya|ireland|dublin|sweden|stockholm|switzerland|zurich|canada|toronto|vancouver|montreal|winnipeg|ottawa|calgary|edmonton|waterloo|quebec|halifax|brazil|sao\s+paulo|mexico|mexico\s+city|argentina|buenos\s+aires|colombia|chile|australia|sydney|melbourne|new\s+zealand|japan|tokyo|osaka|south\s+korea|seoul|china|beijing|shanghai|hong\s+kong|taiwan|taipei|philippines|manila|quezon\s+city|vietnam|ho\s+chi\s+minh|thailand|bangkok|malaysia|kuala\s+lumpur|indonesia|jakarta|israel|tel\s+aviv|uae|dubai|abu\s+dhabi|saudi\s+arabia|riyadh|miami|tampa|orlando|east\s+bay|el\s+cerrito|san\s+diego|san\s+jose|palo\s+alto|mountain\s+view|menlo\s+park|redwood\s+city|santa\s+clara|sunnyvale|oakland|pasadena|irvine|portland|phoenix|charlotte|raleigh|durham|dallas|houston|salt\s+lake|minneapolis|detroit|philadelphia|pittsburgh|baltimore|st\.\s*louis|nashville|sacramento|las\s+vegas|honolulu|glasgow|bristol|leeds|birmingham|liverpool|cambridge|oxford|belfast|hamburg|cologne|stuttgart|lyon|marseille|rotterdam|utrecht|valencia|seville|porto|lisbon|athens|bucharest|sofia|belgrade|ljubljana|slovenia|estonia|tallinn|tartu|latvia|riga|lithuania|vilnius|croatia|zagreb|hungary|budapest|czech|prague|slovakia|bratislava|austria|vienna|belgium|brussels|denmark|copenhagen|norway|oslo|finland|helsinki|latam|latin\s+america|south\s+america|north\s+america|central\s+america|emea|americas)\b|,\s*(?:gb|uk|us|usa|de|fr|nl|pl|se|ch|ie|au|ca|it|ee|si|ar|br|ph|my|id|vn|cz|pt|at|be|jp|kr|mx|cl|co|ua|il|za|eg|tr|ro|bg|hu|lt|lv|hr|sk|gr)(?:\s|$|\|))/i;

function hasForeignRemoteResidue(rawLocation: string): boolean {
  if (!rawLocation) return false;
  if (FOREIGN_UPPER_TOKEN_RE.test(rawLocation)) return true;
  const residue = rawLocation
    .replace(REMOTE_NOISE_STRIP_RE, ' ')
    .replace(/[(),;|/\\]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!residue) return false;
  return FOREIGN_ONLY_LOCATION_REGEX.test(residue) || FOREIGN_UPPER_TOKEN_RE.test(residue);
}

export function evaluateCandidateJobFit(input: CandidateFitInput): CandidateFitResult {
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

  if (title) {
    // 1. Gating non-tech and speculative/open-application roles before positive scoring or software whitelist
    const openPoolRe = /\b(?:agent\s+maestro|open\s+application|general\s+application|talent\s+pool|talent\s+community|talent\s+network|always\s+recruiting|future\s+opportunities|speculative\s+application|freelance\s+ai\s+trainer|ai\s+trainers?(?:\s+network|\s+project)?|language\s+specialist|voice\s+act(?:or|ing)|data\s+annotat(?:or|ion))\b/i;
    const hardHardwareOrDomainExclude = /\b(?:labview|eaxle|hv\s+safety|high\s+voltage|elv\s+design|gpu\s+logic|logic\s+design|asic|fpga|vlsi|wafer|cleanroom|photonic|epoxy)\b/i;
    const explicitSoftwareRole = /\b(?:software|backend|back[- ]end|frontend|front[- ]end|full[- ]?stack|data warehouse|data platform|machine learning|devops|cloud|platform)\s+(?:engineer|developer)\b/i.test(title);
    if (hardHardwareOrDomainExclude.test(title) || openPoolRe.test(title) || openPoolRe.test(company) || /devfuturetalent/i.test(String(input.url || '')) || (NON_TECH_TITLE_REGEX.test(title) && !explicitSoftwareRole)) {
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

    // 1b. Unbacked .NET/C# role gate when title specifies .NET/C# without backed stack overlap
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

    // 2. Reject Senior / Staff / Principal / Lead / Manager / Director / VP / III / IV unless overridden by Intern/Apprentice/Associate
    if (SENIOR_TITLE_REGEX.test(title) && !JUNIOR_OVERRIDE_REGEX.test(title)) {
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

  // 3. Geography check: if location is non-empty, check India vs Foreign-only
  const isBengaluru = BENGALURU_REGEX.test(location) || BENGALURU_REGEX.test(title);
  const isIndia = isBengaluru || INDIA_LOCATION_REGEX.test(location) || INDIA_LOCATION_REGEX.test(title);
  if (title && !TECH_ROLE_SIGNAL_REGEX.test(title) && !WHITELIST_SOFTWARE_TITLE_REGEX.test(title)) {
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
  const hasParenForeignTitle = /\([^)]*\)/.test(title) && (FOREIGN_ONLY_LOCATION_REGEX.test(title) || FOREIGN_UPPER_TOKEN_RE.test(title));
  const titleSuffixM = title.match(/(?:[-\u2013|]|,)\s*([^-\u2013|,]+)$/);
  const titleSuffix = titleSuffixM?.[1] ?? '';
  const hasSuffixForeignTitle = Boolean(titleSuffix && (FOREIGN_ONLY_LOCATION_REGEX.test(titleSuffix) || FOREIGN_UPPER_TOKEN_RE.test(titleSuffix)));
  const isForeignListed = FOREIGN_ONLY_LOCATION_REGEX.test(location) || hasForeignRemoteResidue(location);
  const isGlobalRemote = /\b(?:remote\s*-\s*global|global\s*remote|worldwide|anywhere)\b/i.test(location);

  if (FOREIGN_REMOTE_GEO_LOCK_REGEX.test(`${location} ${input.description || ''}`) || ((FOREIGN_COMMA_TITLE_LOCK_RE.test(title) || hasParenForeignTitle || hasSuffixForeignTitle) && !isIndia && !isGlobalRemote)) {
    return { allowed: false, eligible: false, score: -5000, reasons: ['foreign_geo_locked_remote'], reason: 'foreign_geo_locked_remote', priorityBonus: 0, isBengaluru, isIndia };
  }

  if (location && isForeignListed && !isIndia && !isGlobalRemote) {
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

  // 4. Compute Priority Bonus for Scheduler
  let priorityBonus = 0;
  if (isBengaluru) priorityBonus += 5000;
  else if (isIndia) priorityBonus += 3500;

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
