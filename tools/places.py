# データを取ってきて作る:  pip install duckdb  →  python tools/places.py 2026-12-16.0
#   (版の名前は https://docs.overturemaps.org/release/ を見る。5分ほどかかり、places/ を作り直す)
# Overture Maps の places(日本)から、店名の印 → カテゴリー の小さなファイル群を作る
import sys,duckdb,re,unicodedata,hashlib,os,collections,base64
OUT=os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),'places')
MAP={}
for cat,ks in {
'F':'restaurant bar food_and_beverage_store cafe casual_eatery convenience_store coffee_shop fast_food_restaurant non_alcoholic_beverage_venue food_and_drink farmers_market food_service smoothie_juice_bar brewery food_truck_stand winery food_court alcoholic_beverage_venue distillery lounge',
'D':'personal_or_beauty_service fashion_and_apparel_store pharmacy_and_drug_store hardware_home_and_garden_store electronics_store discount_store personal_care_and_beauty_store flowers_and_gifts_store office_supply_store animal_and_pet_store laundry_service sporting_goods_store vision_or_eye_care_clinic',
'E':'music_venue gym fitness_studio gaming_venue arcade hot_springs movie_theater theatre_venue amusement_park books_music_and_video_store arts_crafts_and_hobby_store toys_and_games_store golf_course swimming_pool skating_rink nightlife_venue dance_club musical_instrument_and_pro_audio_store',
'T':'hotel lodging inn resort bed_and_breakfast private_lodging campground museum castle travel_service aquarium zoo planetarium',
'O':'hospital dental_clinic complementary_and_alternative_medicine health_care specialized_health_care primary_care_or_general_clinic surgery outpatient_care_facility medical_service shipping_or_delivery_service pediatric_clinic physical_medicine_and_rehabilitation animal_or_pet_service',
'J':'gas_station fueling_station taxi_or_ride_share_service'}.items():
    for k in ks.split(): MAP[k]=cat
NOISE={None,'atm','parking','train_station','public_restroom'}
SUB={'spa':'E','onsen':'E','public_bath_house':'E','sauna':'E','day_spa':'E','health_spa':'E','massage_therapy':'O','bike_rental':'J','souvenir_store':'T'}
nk=lambda s:re.sub(r"[\s・･'’`.,、。\-ー－&!?()\[\]「」/]","",unicodedata.normalize('NFKC',s or '').lower())
def good(k): return len(k)>=4 if k.isascii() else len(k)>=2
c=duckdb.connect(); c.execute("INSTALL httpfs;LOAD httpfs;SET s3_region='us-west-2'")
rows=c.execute(f"SELECT names.primary,basic_category,taxonomy.primary,coalesce(confidence,0) FROM read_parquet('s3://overturemaps-us-west-2/release/{sys.argv[1]}/theme=places/type=place/*') WHERE bbox.xmin BETWEEN 122 AND 146 AND bbox.ymin BETWEEN 24 AND 46 AND addresses[1].country='JP' AND names.primary IS NOT NULL").fetchall()
cnt=collections.defaultdict(collections.Counter); solo=[]
for n,b,k,cf in rows:
    if b in NOISE: continue
    code=SUB.get(k) or MAP.get(b,'X')
    if code!='X' and cf<0.4: continue
    toks=re.split(r"[\s\u3000]+",unicodedata.normalize('NFKC',n).strip()); full=nk(n); first=nk(toks[0])
    if good(full): cnt[full][code]+=1
    if len(toks)>1 and first!=full and good(first): cnt[first][code]+=1
    elif len(toks)==1 and full.endswith('店'): solo.append((full,code))
brand={k for k,v in cnt.items() if sum(v.values())>=3}
for f,code in solo:
    for L in range(len(f)-2,1,-1):
        p=f[:L]
        if p in brand and good(p): cnt[p][code]+=1; break
out=collections.defaultdict(list); st=collections.Counter()
for k,v in cnt.items():
    n=sum(v.values()); code,m=v.most_common(1)[0]
    if code=='X' or m/n<0.8: st['不採用']+=1; continue
    if len(k)==2 and (m<5 or m/n<0.9): st['短い']+=1; continue
    h=hashlib.sha256(k.encode()).digest(); sh=((h[0]<<8)|h[1])>>6
    out[sh].append(base64.urlsafe_b64encode(h[2:5]).decode()+(code if m>=3 else code.lower())); st[code if m>=3 else code.lower()]+=1
os.makedirs(OUT,exist_ok=True)
for sh in range(1024): open(f'{OUT}/{sh:03x}.txt','w',newline='').write(''.join(sorted(out[sh])))
print('採用',sum(map(len,out.values())),dict(st))
