# Fes geliştirme ve devam planı

Bu dosya oturumlar arasında kararları, uygulama sırasını ve doğrulama sonuçlarını taşır. İlk sürümde yalnızca plan hazırlandı. Aşağıdaki kutular uygulama ve doğrulama tamamlandıkça işaretlenecek.

**Sıradaki iş** — 1. adımda komutların ACP üzerinden nasıl duyurulduğunu ve yanıtların nasıl ayırt edilebildiğini incele. Ardından 2. adımdaki kısa teknik öneriyi yaz. Komut yönetimi en yüksek öncelik. Geçmiş aktarımı bağımsız ilerleyebilir.

## Karar kaydı

- Fes ile ajan arasındaki katman ince kalacak. MCP, araç çalıştırma, izin kararları, model seçenekleri, skill ve plugin yönetimi, hedefler ve ajanın kendi bağlam sıkıştırması ajanda kalır. Fes ajanların sağladığı işlemleri sunar, ortak geçmişi ve ajanlar arası koordinasyonu yönetir.
- Bir ajanın başka ajandaki skill'i bulup kullanabilmesi örnek alınacak. Ajanın mevcut davranışını koruyup tek başına yapamadığı bir işi mümkün kılan eklemeler değerlidir.
- Yeni bir ajan komutu geldiğinde Fes sürümü çıkarmadan kullanılabilmeli. Komut adlarına bağlı mevcut düzeltmeler geçici uyumluluk çözümleri. Karşılıkları doğrulanana kadar çalışan davranışı koru.
- Ajan değişiminde orijinal mesajları koru. Otomatik AI özeti, ek model isteği veya otomatik `/compact` ekleme. Mevcut bütçeyi ölçmeden büyütme. Aktarılan metin yine giriş tokenı tüketir.
- Kullanıcı teknik tercihleri tek tek yapmak istemiyor. Önce standartları, gerçek adaptörleri ve iyi uygulamaları incele. Yerleşik çözüm varsa gerekçesiyle öner. Güvenilir bir yöntem yoksa davranışı değiştiren seçenekleri ve bedellerini kullanıcıyla kararlaştır. AGENTS.md gereği büyük, yapısal veya belirsiz düzenlemeden önce kısa bir özet sunup onay bekle.
- Ayrı MCP yöneticisi, kendi goal motorumuz, plugin altyapısı, genel bir adaptör çatısı veya ACP'yi değiştirmek bu planın kapsamı dışında. Yeni bir `/fork` arayüzü ve tur bazlı diff henüz kararlaştırılmadı.

## Başlangıç durumu

- [x] Önceki oturumda bilgi komutları için geçici panel, `/compact` bildirimi, `/logout` onayı ve aynı satırda özel soru yanıtı eklendi. Önceki doğrulamada tip kontrolü ve 13 ilgili terminal testi geçti. Çıkış işlemi testte taklit edildi. Eski kayıtlar temizlenmedi.
- Bu değişiklikler plan yazılırken çalışma ağacındaydı. Başlarken `git status --short` ve ilgili diff'leri oku. Mevcut düzenlemeleri koru. İstenmedikçe commit veya push yapma.
- İlk incelemedeki sürümler `@agentclientprotocol/sdk` 2.16.1, `claude-agent-acp` 0.119.2 ve `codex-acp` 2.18.0. Yeniden başlarken `package.json`, `bun.lock` ve fiilen kullanılan binary sürümlerini kontrol et. OpenCode ve Antigravity kurulu program üzerinden açılıyor.

## 1. ACP ve adaptörlerde mevcut desteği çıkar

- [ ] `src/agents.ts` içindeki `connectAgent`, `src/chat.ts` içindeki `open`, `receive`, `prompt` ve ilgili TUI kodunu oku. SDK'nın `unstable` tiplerini, adaptörün gerçekten gönderdiği veriyi ve Fes'in kullandığı alanları karşılaştır.
- [ ] Önce komutlarla başla. Geçici test profillerinde yeni oturum, resume ve ajan değişimi sırasında komut listesini ve güncellemeleri incele. Bilgi komutu, parametreli komut, skill ve normal prompt için olay sırasını karşılaştır. Gerçek hesap bilgilerini, proje içeriğini ve ham oturum kayıtlarını plana koyma.
- [ ] Aşağıdaki tabloyu her ajan için kısa bulgularla güncelle. Standart alan, deneysel alan ve adaptöre özgü `_meta` ayrımını kaydet. Kurulu olmayan veya denenemeyen ajanı “doğrulanmadı” diye işaretle. Tipte alan bulunması tek başına çalışma kanıtı sayılmaz.

| Konu | Fes'teki başlangıç noktası | Araştırılacak eksik |
|---|---|---|
| Komutlar | `available_commands_update`, `input.hint`, `isSessionCommand` | Kaynak, sunum, geçmişe yazılma ve komut çakışması için güvenilir sinyal var mı? |
| Yetenekler ve oturum | initialize, session info, resume, rewind için cursor ve fork | Hangi özellikler duyuruluyor, hangi alanlar kullanılmıyor? |
| Tool ve içerik | `withTool`, `withReply`, görseller | Durum, konum, çıktı türü, hata ve zengin içerik aktarımında ne kayboluyor? |
| Steering ve arka plan | `sendQueued`, `steer`, `receiveTask` | Uzun işler, iptal, geç yanıt ve bildirimlerde ajan hangi işlemleri destekliyor? |
| Kullanım ve kimlik | `usage_update`, quota, login, logout | Context, hesap kotası, oturum durumu ve yeniden giriş bilgileri doğru güncelleniyor mu? |

## 2. Komut yönetimi için kanıta dayalı karar ver

Standart ACP akışında ajan komut listesini duyurabilir. Komut metni normal `session/prompt` içinde gönderilir. Ad, açıklama ve argüman ipucu tek başına bir yanıtın geçici panelde açılacağını veya geçmişten çıkarılacağını söylemez.

- [ ] T3 Code, OpenCode ve mümkünse Zed'in gerçek komut işleme kodunu incele. Menü kaynağını, kuyruğu, yerel komutları, ajan yanıtını ve geçmişe kaydı ayrı ayrı karşılaştır. Doğrudan SDK erişimine dayanan bir davranışın Fes'in ACP bağlantısında karşılığı var mı kontrol et. Kaynak bağlantılarını ve sürümü bu bölüme ekle.
- [ ] `/usage`, `/status`, `/context`, `/skills`, `/plugin list`, `/mcp` ve desteklenen alt komutlar, `/compact`, `/logout`, `/review`, `/goal` ve özel skill'ler için beklenen sonucu tabloya yaz. Komutu kim çalıştırıyor, hangi oturumda, nerede gösteriliyor, kalıcı mı, iptal nasıl çalışıyor?
- [ ] Kararı burada kaydet. Güvenilir protokol bilgisi varsa önce onu kullan. Yoksa doğrulanmış adaptör bilgisiyle sınırlı istisnaların maliyetini açıkla. Yanıt metninden, komut açıklamasından veya model çağrısı yapılmamasından tahminle geçmiş silme. Bilinmeyen komutun gerçek iş başlatabileceğini varsay.
- [ ] Fes ve ajanın aynı isimdeki komutlarına erişimi incele. Özellikle `/model`, `/permissions`, `/config`, `/help` ve aynı isimli skill'leri dene. Yerleşik çözüm bulunmazsa kullanıcıya somut çakışma örneği ve seçeneklerle dön.

## 3. Komut akışını küçük değişikliklerle uygula

- [ ] `src/tui/prompt.tsx` ve `src/tui/app.tsx` içinde mevcut menüyü geliştir. Fes, ajan ve skill kaynağını ayırt et. Ajanın açıklamasını ve argüman ipucunu kullan. Liste yenilendiğinde eski ajanın komutları kalmasın. İpucundan zorunlu parametre veya seçenek uydurma.
- [ ] `src/chat.ts` içinde kuyruk sınırlarını düzelt. Bekleyen normal mesaj, slash komutu ve sonraki mesaj birbirine eklenmesin. Komutun başına aktarım geçmişi ekleme. Normal mesajların mevcut gruplama ve steering davranışını koru. Çok satırlı bir mesajın içinde geçen slash metnini ayrı komut sayma.
- [ ] 2. adımdaki karara göre geçici komutları ele al. Aktif oturumda çalışsınlar. Paneldeki çıktı ve iptal sonrası geç gelen parçalar sohbet, ↑, ana ekran, `/resume`, rewind veya ajana aktarılan geçmişe sızmasın. Eski kayıtları otomatik silme.
- [ ] `/compact` sonucunu doğru bildir. `/logout` aktif hesap için onay gerektirsin ve profil korunsun. Özel skill, review ve gerçek görevler kaybolmasın. Desteklenmeyen komutlar için yerel bir taklit oluşturma.
- [ ] Testlerde yeni komutun kod değişmeden görünmesini, isim çakışmasını, argümanları, kuyruk sırasını, hata ve Esc davranışını, ajan değişimini ve yeniden açmayı doğrula. Hesaptan çıkış ve dış sistem işlemlerini taklit et.

## 4. Ajanlar arası geçmiş aktarımını optimize et

- [ ] `src/handoff.ts` içindeki `withHistory` bugün mesajları birleştirip son 64.000 karakteri alıyor. `src/chat.ts` içindeki normal geçiş, `/ask`, `/btw` ve `seen_message_id` akışlarını izle. Başarılı geçişte yalnızca görülmeyen mesajların aktarılmasını koru.
- [ ] Önce test ekle. Kısa geçmiş, tam sınır, büyük tool ve shell çıktısı, tek başına bütçeyi aşan mesaj, eski kullanıcı kısıtı, son düzeltme, Unicode, hata, iptal ve A → B → A geçişini kapsa.
- [ ] Bütçe içindeki geçmişi aynen geçir. Taşınca eski ve büyük araç çıktılarını önce kısalt. Kullanıcı talimatlarını, son konuşmayı ve gerekli sonuçları koru. Mesajları kronolojik sırada, yazar bilgisiyle aktar. Tek bir aşırı büyük mesajı kesmek zorunluysa kesintiyi açıkça işaretle. Yeni promptu kesme. Kalıcı geçmişi değiştirme.
- [ ] Eksiltilen içeriği ajana bildir, kullanıcıya kısa ve kalıcı olmayan bir uyarı göster. Karakter sınırını kesin token sayısı gibi sunma. Aynı örneklerde önceki ve yeni aktarım boyutunu, korunan kullanıcı mesajlarını ve ek model çağrısı olmadığını karşılaştır.

## 5. Kalan ACP iyileştirmelerini sırala

- [ ] 1. adımdaki somut eksiklerden kullanıcıya fayda sağlayanları seç. Her biri için mevcut ajan özelliği, Fes'teki görünür eksik, destek yokken davranış ve en küçük test kaydedilsin.
- [ ] Önce kaybolan olayları ve yanlış durumları düzelt. Ardından ajanların sunduğu ek bilgileri mevcut yüzeylerde göster. Her desteklenen alan için yeni ekran veya ayar oluşturma.
- [ ] Ajanlar arası skill paylaşımı gibi tamamlayıcı özellik önerilerini ayrı tut. Mimari değişiklik gereken işleri kendiliğinden başlatma.

## Doğrulama ve devir

- `bun run typecheck`, değişikliğe uygun `bun test` ve `git diff --check` çalıştır. TUI için `test/switch.test.tsx` geçici profiller, gerçek ajan programları ve yerel sahte API kullanıyor. Panel, dar terminal, klavye odağı, Esc ve geç gelen yanıtları kontrol et.
- Her oturum sonunda tamamlanan kutuları işaretle. Aşağıya kararın nedenini, değişen dosyaları, test sonuçlarını, doğrulanamayanları ve bir sonraki somut işi yaz. Üstteki “Sıradaki iş” satırını güncelle.

### Başvuru kaynakları

- [ACP komutları](https://agentclientprotocol.com/protocol/slash-commands) · [ACP başlangıç ve yetenekler](https://agentclientprotocol.com/protocol/initialization)
- [T3 Code komutları ve kuyruk](https://github.com/pingdotgg/t3code/blob/main/docs/user/composer.md) · [Claude entegrasyonu](https://github.com/pingdotgg/t3code/blob/main/docs/user/providers-claude.md)
- [OpenCode Claude Agent](https://opencode.ai/docs/claude-agent/) · [OpenCode bağlam sıkıştırması](https://opencode.ai/docs/compaction/)

### Oturum notları

- Plan oluşturuldu. Önceki çalışma korundu. Komutlar için standart bir modal veya geçmiş politikası doğrulanmadı. Adaptör incelemesi ve karşılaştırmalı uygulama araştırması bekliyor.
