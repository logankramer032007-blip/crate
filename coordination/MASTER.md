# Crate 2.0 · Master prompt

You are acting as a senior machine learning engineer, music information retrieval researcher, audio signal processing engineer, recommendation systems architect, full-stack developer, database engineer and product designer.

Your assignment is to comprehensively upgrade my existing music discovery application, Crate, into an advanced, highly accurate, sound-first music recommendation platform.

EXISTING PROJECT

GitHub repository:
https://github.com/logankramer032007-blip/crate

Live website:
https://logankramer032007-blip.github.io/crate/

You have permission to inspect the repository, analyze the existing application, create a development branch, implement improvements, write tests, run benchmarks and prepare a working upgraded version.

Preserve the existing production website and user data until the upgraded version has been validated. Do not publish over production, incur expenses or subscribe to paid services without my approval.

Do not stop after producing an implementation plan. Proceed through implementation, testing, optimization and verification wherever technically possible.

## 1. PRIMARY PRODUCT OBJECTIVE

Build a music recommendation system capable of identifying songs that genuinely sound alike, even when they have:

- Different artists
- Different genres
- Different release dates
- Different levels of popularity
- Different geographic origins
- Different audiences
- No shared listeners
- No previous recommendation relationships
- No established following
- No shared producers

The primary competitive advantage of Crate should be its ability to understand the actual sound of music.

A listener should be able to provide a song they enjoy and discover unfamiliar music that captures the specific musical characteristics responsible for their enjoyment.

Crate should work especially well for underground music, niche subgenres, emerging artists and music that conventional popularity-driven discovery systems overlook.

Design the system to function effectively for a completely new user with no listening history.

Do not require collaborative filtering or an existing user base for the core recommendation engine to work.

## 2. COMPREHENSIVE EXISTING CODE AUDIT

Before modifying anything, inspect the entire repository and interact with the live application using browser-based computer control.

Review all application files, including:

- index.html
- app.js
- worker.js
- learning.js
- dna.js
- js/tools.js
- js/library.js
- js/sound.js
- js/catalog.js
- js/breakdowns.js
- js/taste.js
- js/history.js
- js/ranking.js
- js/finding.js
- js/search.js
- js/results.js
- js/player.js
- js/playlists.js
- js/extras.js

Also inspect any additional files, stylesheets, service workers, backend services, deployment configurations, database schemas, dependencies and tests that exist.

Use the current repository as the source of truth. Account for changes made since this prompt was written.

Document:

- Every existing user-facing feature
- The complete recommendation pipeline
- Candidate generation methods
- Audio processing methods
- Ranking equations and weights
- Personalization mechanisms
- Data storage
- External integrations
- Performance bottlenecks
- Mobile limitations
- Error handling
- Privacy implications
- Technical debt
- Existing bugs
- Missing functionality
- Discrepancies between the interface and implementation

Create a feature-preservation checklist.

Establish a reproducible baseline before rebuilding the engine.

Preserve the useful existing functionality and visual identity of Crate.

## 3. CORE RECOMMENDATION ARCHITECTURE

Implement a hybrid architecture consisting of:

A. Audio embedding retrieval
B. Detailed acoustic feature extraction
C. A weighted music knowledge graph
D. Multi-stage recommendation ranking
E. Personalized preference learning
F. Intelligent candidate exploration
G. Continuous evaluation

Research current open-source approaches to music information retrieval and select the architecture with the strongest practical balance of accuracy, speed, scalability, licensing and operating cost.

Do not assume a knowledge graph automatically improves recommendation accuracy.

Implement comparison benchmarks between:

- The existing Crate algorithm
- Audio embedding retrieval alone
- Audio embeddings with detailed acoustic features
- Audio embeddings with knowledge graph reranking
- The complete personalized hybrid system

Use measured results to determine which components contribute meaningful improvements.

## 4. ADVANCED AUDIO INTELLIGENCE

Crate currently uses:

Xenova/larger_clap_music_and_speech

It processes audio into normalized 512-dimensional embeddings and compares them using vector similarity.

Retain the existing model as a baseline.

Research and evaluate suitable music-specific models, including:

- CLAP
- MERT
- MusicNN
- OpenL3
- Essentia music embeddings
- Discogs-EffNet
- Other current open-source music representation models

Verify the availability, model licenses, commercial-use restrictions, hardware requirements and inference performance of each candidate.

Choose models based on actual benchmark results.

Where beneficial, implement a combination of complementary models.

Avoid unnecessary model downloads or inference costs.

Build a modular embedding interface so models can be replaced without rewriting the application.

Do not combine incompatible embedding spaces through simple averaging. Use separately calibrated similarity scores or a properly evaluated fusion method.

Implement versioned embeddings and reproducible preprocessing.

## 5. SECTION-LEVEL AUDIO ANALYSIS

Replace the dependence on a single averaged song representation with a multi-resolution representation.

When authorized audio is available, analyze individual sections of a recording.

Identify or estimate:

- Introductions
- Verses
- Choruses
- Hooks
- Bridges
- Instrumental passages
- Beat switches
- Drops
- Outros
- Significant changes in instrumentation
- Significant changes in vocal delivery
- Significant changes in energy

Retain independent embeddings for meaningful sections.

Use overlapping audio windows where appropriate.

Store both:

1. A global representation of each recording
2. Multiple local representations of its sections

For short previews, divide the available audio into informative windows while avoiding excessive duplication.

Detect and reduce the influence of:

- Silence
- Long fades
- Unrepresentative intros
- Spoken announcements
- Low-quality recordings
- Excessive clipping
- Corrupt audio

Avoid assuming that a short preview represents the complete recording.

Implement confidence scoring based on the amount, diversity and quality of audio analyzed.

Allow similarity to be calculated using:

- Overall song similarity
- Strongest matching section
- Multiple matching sections
- Similarity across the progression of a song
- User-selected audio sections
- Consistency of musical characteristics

Prevent a single coincidental matching sound from dominating an otherwise unrelated recommendation.

## 6. MULTIDIMENSIONAL MUSICAL ANALYSIS

Build independent feature representations for the following musical dimensions wherever the available audio and validated models support them.

RHYTHM AND DRUMS

- BPM
- Perceived tempo
- Half-time and double-time relationships
- Groove
- Swing
- Syncopation
- Drum density
- Kick patterns
- Snare placement
- Hi-hat patterns
- Rhythmic complexity
- Percussion texture
- Onset patterns

VOCALS

- Vocal presence
- Vocal texture
- Pitch distribution
- Vocal intensity
- Melodic versus spoken delivery
- Rap flow and cadence
- Vocal layering
- Harmonies
- Breathiness
- Distortion
- Pitch correction characteristics
- Vocal effects
- Vocal prominence in the mix

INSTRUMENTATION

- Electric and acoustic guitars
- Synthesizers
- Piano and keys
- Bass guitars
- 808 bass
- Acoustic drums
- Electronic drums
- Strings
- Ambient textures
- Instrument density
- Instrument interaction
- Instrument timbre

MELODY AND HARMONY

- Key and mode
- Chord progression characteristics
- Harmonic movement
- Melodic contour
- Melodic complexity
- Repetition
- Dissonance
- Tonal brightness
- Chord density

PRODUCTION AND SOUND DESIGN

- Distortion
- Saturation
- Compression
- Dynamic range
- Reverb
- Delay
- Stereo width
- Spatial depth
- Spectral brightness
- Frequency distribution
- Bass emphasis
- Mix density
- Lo-fi characteristics
- Raw versus polished production
- Atmospheric versus dry production
- Vintage versus modern production characteristics

ENERGY AND EMOTIONAL CHARACTERISTICS

- Perceived intensity
- Aggression
- Melancholy
- Warmth
- Darkness
- Dreaminess
- Tension
- Euphoria
- Nostalgia
- Relaxation
- Emotional ambiguity
- Energy progression

SONG STRUCTURE

- Arrangement density
- Section repetition
- Energy changes
- Build-ups
- Transitions
- Beat switches
- Vocal-to-instrumental ratio

Separate directly measured properties from model-estimated characteristics and subjective interpretations.

Attach confidence values to uncertain features.

Never fabricate measurements or claim a musical property was directly detected when it was inferred through a general text embedding.

Evaluate source separation for isolating vocals, drums, bass and other instruments when processing rights, hardware and performance allow it.

Use source separation selectively if its computational cost is too high for routine searches.

## 7. MUSIC KNOWLEDGE GRAPH

Implement a weighted, heterogeneous knowledge graph representing the relationships between recordings and musical characteristics.

Potential node types include:

- Recording
- Song
- Artist
- Album
- Producer
- Song section
- Instrument
- Vocal characteristic
- Production technique
- Rhythm pattern
- Mood
- Musical texture
- Audio cluster
- Genre
- Subgenre
- Release period
- User preference

Potential relationships include:

- SOUNDS_SIMILAR_TO
- HAS_SIMILAR_VOCALS
- HAS_SIMILAR_DRUMS
- HAS_SIMILAR_BASS
- HAS_SIMILAR_PRODUCTION
- HAS_SIMILAR_MELODY
- HAS_SIMILAR_ATMOSPHERE
- HAS_SIMILAR_STRUCTURE
- CONTAINS_INSTRUMENT
- CONTAINS_SECTION
- BELONGS_TO_AUDIO_CLUSTER
- PRODUCED_BY
- PERFORMED_BY
- HAS_CHARACTERISTIC
- USER_PREFERS
- USER_DISLIKES
- USER_PREFERS_IN_CONTEXT

Each relationship should include applicable information such as:

- Strength
- Confidence
- Evidence source
- Model version
- Creation date
- Validation status

Prioritize acoustically derived relationships.

Producer credits, genre, artist information and shared listener data should provide supplemental context.

Do not allow shared audiences or producer relationships to automatically qualify a poor acoustic match.

Implement weighted graph traversal, neighborhood expansion and other appropriate graph recommendation techniques.

Use graph traversal to discover songs connected through multiple meaningful musical characteristics.

Prevent high-degree nodes, generic genres and popular artists from dominating graph traversal.

Limit graph expansion intelligently.

Use sparse relationships and nearest-neighbor connections instead of creating every possible song-to-song relationship.

Evaluate whether a dedicated graph database is necessary.

Prefer an efficient implementation using PostgreSQL relationship tables, an embedded graph structure or another inexpensive solution when it provides equivalent functionality.

## 8. VECTOR DATABASE AND CATALOG

The existing application relies heavily on discovering candidate artists before evaluating their audio.

Address this limitation by building a persistent, searchable index of authorized audio representations.

Every recording that Crate is permitted to analyze and index should become searchable through its acoustic characteristics.

Investigate:

- PostgreSQL with pgvector
- FAISS
- HNSW
- Qdrant
- Browser-based vector indexes
- Other appropriate approximate nearest-neighbor systems

Choose a solution based on cost, recall, response time, memory usage and deployment simplicity.

Support:

- Exact similarity search for small libraries
- Approximate nearest-neighbor retrieval for larger catalogs
- Incremental indexing
- Batch processing
- Embedding versioning
- Duplicate detection
- Recording identification
- Model upgrades
- Index rebuilding
- Efficient vector caching
- Background processing
- Metadata updates

Never perform unnecessary repeated audio inference for recordings with valid cached representations.

Track indexed catalog coverage honestly.

Develop an authorized catalog expansion strategy that allows Crate to discover unfamiliar artists independently of existing listener relationships.

Evaluate artist-submitted music, authorized uploads, appropriately licensed datasets and music providers that permit the required processing.

Do not represent an index containing a few thousand analyzed recordings as having comprehensive coverage of millions of songs.

## 9. MUSIC SOURCES AND PROVIDER INTEGRATIONS

Audit all existing integrations, including:

- Apple Music
- iTunes Search API
- Deezer
- Audius
- MusicBrainz
- ListenBrainz
- Spotify playlist handling
- SoundCloud links
- Existing producer-credit sources

Research additional legitimate music sources and metadata providers.

Verify current official documentation and terms before integrating them.

Create a capability matrix for each source covering:

- Search
- Metadata
- Playback
- Preview playback
- Audio analysis
- Machine learning inference
- Embedding storage
- Derived feature storage
- Commercial use
- Attribution
- Rate limits
- Geographic restrictions
- Operating cost

Treat permission to play a preview, permission to analyze audio and permission to permanently index derived features as separate capabilities.

Do not bypass access controls, DRM, authentication requirements or provider restrictions.

Do not fetch protected music from unauthorized external sources.

Use audio explicitly supplied or authorized for the relevant analysis.

Where a provider only permits metadata or playback, restrict the integration to those functions.

Preserve functional discovery through permitted alternatives when a provider becomes unavailable.

## 10. INTELLIGENT PREVIEW SELECTION

Improve the existing 30-second preview experience.

When multiple permitted previews exist for the same recording, identify which one best represents the musical characteristics of the recommendation.

Verify that previews refer to the correct recording.

Distinguish between:

- Original recordings
- Remasters
- Live versions
- Remixes
- Covers
- Clean versions
- Sped-up versions
- Slowed versions
- Instrumental versions

Use available identifiers such as ISRC, artist, recording title, duration and release information.

For previews authorized for analysis, evaluate:

- Vocal presence
- Silence
- Musical activity
- Representative instrumentation
- Audio quality
- Similarity to the seed song
- Whether the preview contains the characteristics responsible for the recommendation

Prefer a representative available preview over an uninformative introduction.

Do not automatically reject instrumental sections when the instrumental is what makes the recommendation relevant.

Allow switching between available authorized previews when possible.

Respect provider-defined clip boundaries.

Improve playback reliability, failure recovery, loading speed and mobile compatibility.

## 11. MULTI-STAGE RECOMMENDATION PIPELINE

Implement the following recommendation stages.

STAGE 1 — QUERY UNDERSTANDING

Analyze the seed song, uploaded audio, description, selected songs or playlist.

Determine its dominant musical characteristics, distinctive sections and relevant user preferences.

STAGE 2 — BROAD CANDIDATE RETRIEVAL

Retrieve candidates from multiple independent sources:

- Global audio embeddings
- Section-level embeddings
- Vocal similarity
- Production similarity
- Rhythm similarity
- Instrumentation similarity
- Musical feature similarity
- Knowledge graph relationships
- Audio clusters
- User library
- Authorized metadata discovery

Use adaptive candidate pool sizes.

For a sufficiently large index, benchmark retrieving hundreds or thousands of candidates before detailed ranking.

Do not require expensive live audio processing of thousands of songs per search.

STAGE 3 — CANDIDATE CONSOLIDATION

Remove duplicate recordings and unavailable results.

Combine candidate evidence from different retrieval channels.

Preserve information explaining why each candidate entered the pool.

STAGE 4 — DETAILED ACOUSTIC RERANKING

Compare the strongest candidates against the query through multiple musical dimensions.

Use the following as an initial experimental weighting configuration:

- 30% overall audio embedding similarity
- 15% section-level similarity
- 10% vocal similarity
- 10% rhythm and drum similarity
- 10% production and timbre similarity
- 8% instrumentation similarity
- 5% melodic and harmonic similarity
- 5% mood and energy similarity
- 4% knowledge graph evidence
- 3% personalized preference adjustment

These are adjustable starting hypotheses, not scientifically established optimal values.

Calibrate each similarity signal to a comparable scale.

Account for missing data, confidence, correlated features and differences between music styles.

Learn improved weights from validated feedback.

Dynamically adjust weights based on the query.

For example, instrumental music should not receive a penalty because vocal features are unavailable.

STAGE 5 — QUALITY CONTROL

Reject low-confidence matches where appropriate.

Identify false positives caused by shared production artifacts, similar loudness or generic genre characteristics.

Prevent metadata from rescuing an unacceptable acoustic match.

STAGE 6 — DIVERSITY AND NOVELTY

Apply diversity-aware reranking.

Avoid excessive repetition of:

- Artists
- Albums
- Producers
- Recordings
- Extremely similar songs
- Previously rejected songs
- Recently recommended songs

Use methods such as maximal marginal relevance where appropriate.

Preserve genuinely excellent matches even when they are popular.

STAGE 7 — FINAL RESULTS

Return the highest-quality recommendations with meaningful explanations, confidence information and playable or linkable results.

## 12. PERSONALIZED TASTE DNA

Expand the existing learning.js, dna.js and taste.js systems.

Create an evolving representation of what a listener enjoys across different musical characteristics.

Learn from:

- Explicit likes
- Explicit dislikes
- Saved tracks
- Repeated previews
- Completed previews
- Replays
- Skips
- Selected recommendation traits
- Playlist additions
- Direct written feedback
- Artist exclusions
- Search refinements

Treat explicit feedback as stronger evidence than implicit behavior.

Do not interpret playback failures, interruptions, background activity or unplayed results as dislikes.

Account for context.

A user who enjoys distorted guitars in alternative rock may not necessarily want distorted vocals in melodic rap.

Support multiple taste profiles or preference clusters.

Avoid reducing every user's music taste to one averaged vector.

Implement:

- Short-term session preferences
- Long-term preferences
- Context-dependent preferences
- Preference confidence
- Time decay
- Negative preferences
- Exploration opportunities
- Feedback undo
- Learning pause
- Preference reset
- Taste data export and import

Preserve the existing principle that removing a rating removes its learned influence.

Keep personal listening information local by default.

Do not silently upload private listening histories or audio files.

## 13. DISCOVERY MODES

Preserve and improve all existing discovery functionality.

Add the following modes where useful.

CLOSEST SOUND

Find the most acoustically similar songs possible.

SAME PRODUCTION

Prioritize sound design, mixing, instrumental texture and production techniques.

SAME VOCALS

Prioritize vocal delivery, texture, effects, cadence and melodic characteristics.

SAME BEAT

Prioritize drums, rhythm, groove, bass and percussion.

SAME ATMOSPHERE

Prioritize emotional character, spatial qualities, energy and overall atmosphere.

UNDERGROUND

Find acoustically similar music from less-established artists.

CROSS-GENRE

Discover music that shares acoustic characteristics across conventional genre boundaries.

DEEP DISCOVERY

Explore less obvious relationships while maintaining a minimum level of musical similarity.

MATCH THIS SECTION

Allow users to select a specific portion of an authorized audio recording and discover music resembling that portion.

Keep the default interface extremely simple.

A user should be able to search for one song and receive good recommendations without adjusting any settings.

Place advanced controls behind an expandable panel.

## 14. MULTI-SONG DISCOVERY

Preserve the existing ability to combine up to five songs.

Evaluate whether the limit can be increased without compromising speed or accuracy.

Support several matching strategies:

- Find the shared characteristics of all songs
- Find music similar to each song individually
- Find a weighted blend
- Prioritize one selected song
- Find bridges between different musical styles
- Exclude characteristics from a selected song

Allow users to assign individual importance to each seed.

Avoid relying exclusively on an averaged embedding.

Identify whether selected songs form one coherent sound or multiple distinct musical clusters.

When they form multiple clusters, represent them separately and allocate recommendations intelligently.

## 15. PLAYLIST INTELLIGENCE

Preserve Crate's existing playlist import functionality, including supported public links, uploaded files and pasted lists of songs.

Improve playlist matching by identifying multiple musical clusters within a playlist.

Analyze:

- Common musical characteristics
- Dominant production styles
- Vocal characteristics
- Energy distribution
- Distinct subgroups
- Representative tracks
- Outlier tracks
- Missing musical connections

Recommend songs that fit naturally within the playlist.

Provide options for:

- New artists only
- Existing artists
- Similar songs
- Filling musical gaps
- Expanding a specific cluster
- Removing duplicate suggestions
- Creating smooth transitions
- Ordering music by energy and compatibility

Preserve the existing playlist drafts, saved sessions, feedback and recovery functionality.

Show how many playlist tracks were successfully identified and analyzed.

Explain unavailable or unmatched recordings.

## 16. EXPLAINABLE RECOMMENDATIONS

Every recommendation should have a clear, evidence-based explanation.

Example:

"This track shares the hazy synthesizers, spacious production, soft vocal delivery and slow-moving bass of your selected song."

Provide an optional detailed breakdown showing relevant dimensions such as:

- Overall sound
- Vocals
- Production
- Drums
- Instrumentation
- Atmosphere
- Melody
- Energy

Show meaningful differences alongside similarities.

Avoid fabricated precision.

Do not display a 98% match unless the scoring system has been calibrated to justify that interpretation.

Distinguish similarity scores from prediction confidence.

Generate explanations from measured or validated features.

Do not require a paid language model for basic explanations.

Use deterministic explanation templates as an efficient fallback.

## 17. EXISTING FEATURE PRESERVATION

Maintain or improve the following existing capabilities:

- Song search
- Search suggestions
- Apple Music, Deezer and Audius integrations where permitted
- Audio uploads
- Description-based discovery
- Weighted multi-song searches
- Advanced search settings
- Underground artist preferences
- Energy controls
- Mood controls
- Raw versus polished production controls
- Era controls
- Artist exclusions
- Song exclusions
- Recommendation history
- Recently shown result suppression
- Digging deeper from a result
- Saved searches and vibes
- Navigation through previous discoveries
- Song breakdowns
- Focused musical traits
- Recommendation explanations
- Feedback-based reranking
- Taste DNA
- Audio previews
- Playback queue
- Keyboard controls where implemented
- Media session controls
- Playlist import
- Playlist recommendations
- Playlist sequencing
- Deep Cuts
- New releases
- Local music library
- Artist batch additions
- Library import and export
- Mobile compatibility
- Installable application functionality
- Lightweight fallback mode
- Local-first audio processing
- Optional analysis server support

Verify each feature against the actual source code.

Do not remove functioning features merely to simplify implementation.

## 18. PERFORMANCE AND COST OPTIMIZATION

My budget should remain as close to zero as reasonably possible.

Prefer:

- Open-source software
- Local processing
- Free hosting where suitable
- Static frontend hosting
- Efficient background workers
- Quantized inference models
- Incremental indexing
- Reusable embeddings
- Browser caching
- IndexedDB
- Batch processing
- Efficient database queries
- Lazy loading
- WebAssembly
- WebGPU where supported
- CPU fallbacks

Retain GitHub Pages for the frontend if practical.

Introduce a separate backend only where it provides material benefits.

Design the system so it can operate in three configurations:

1. Local-only, zero recurring hosting cost
2. Low-cost hosted catalog and recommendation service
3. Scalable production infrastructure

Do not make expensive infrastructure mandatory for basic use.

Benchmark the following provisional performance targets:

- Initial interface load under two seconds where practical
- Search suggestions under 500 milliseconds when cached
- Indexed recommendation retrieval under one second when warm
- First useful indexed recommendations within three seconds
- Responsive processing progress for uncached analysis
- No unnecessary model redownloads
- No main-thread freezing
- Reliable cancellation of active searches
- Graceful recovery from mobile memory limitations

Measure cold-start and warm-start performance separately.

Clearly report hardware assumptions, network conditions and actual results.

Create a cost breakdown for catalogs containing:

- 10,000 recordings
- 100,000 recordings
- 1 million recordings
- 10 million recordings

Include storage, compute, indexing, bandwidth and maintenance costs.

Do not activate paid resources without approval.

## 19. USER INTERFACE AND EXPERIENCE

Preserve Crate's existing visual identity, branding and simplicity.

Improve the design to feel like a polished, premium music discovery product.

Prioritize:

- Fast song search
- Minimal friction
- Clear visual hierarchy
- Large album artwork
- Smooth playback transitions
- Consistent controls
- Mobile-first layouts
- Accessible typography
- Responsive interactions
- Useful loading states
- Clear error messages
- Keyboard accessibility
- Reduced-motion support

Keep the primary experience focused on:

1. Choosing a song
2. Finding similar songs
3. Listening
4. Refining recommendations
5. Saving discoveries

Avoid overwhelming users with technical information.

Place complex analysis behind optional expandable sections.

Provide intuitive controls for refining the results, including:

- More like this
- Less like this
- Same vocals
- Same production
- Same atmosphere
- More underground
- More experimental
- Closer matches
- Different artists

Make refinements update efficiently without unnecessarily repeating the entire analysis pipeline.

## 20. TESTING AND QUALITY EVALUATION

Develop a reproducible evaluation framework.

Build a benchmark containing authorized audio examples spanning:

- Underground rap
- Rage
- PluggnB
- Cloud rap
- Alternative rock
- Grunge
- Emo
- Shoegaze
- Indie
- Dream pop
- Electronic music
- R&B
- Jazz
- Acoustic music
- Metal
- Classical music
- Other distinct musical styles

Include challenging test cases such as:

- Similar production with different vocals
- Similar vocals with different production
- Similar sounds across genres
- Similar songs from different decades
- Songs by the same artist that sound completely different
- Songs with misleading introductions
- Beat switches
- Obscure artists with limited metadata
- Instrumental music
- Multiple versions of the same recording
- Highly diverse playlists

Evaluate:

- Precision at 5 and 10
- Recall at 10 and 50
- Normalized discounted cumulative gain
- Candidate retrieval recall
- Artist diversity
- Catalog coverage
- Novelty
- Duplicate rate
- Recommendation repetition
- Human-rated musical similarity
- User satisfaction
- Search latency
- Memory consumption
- Audio processing time
- Provider failure rate
- Cold-start performance

Create a blind comparison tool where a listener can compare the original Crate recommendations with the upgraded recommendations without knowing which algorithm generated each list.

Allow users to rate:

- Overall similarity
- Vocal similarity
- Production similarity
- Musical enjoyment
- Discovery quality
- Whether they would save the song

Separate evaluation of acoustic similarity from personal enjoyment.

Do not use the same embedding model that generates recommendations as the sole judge of their accuracy.

Prevent evaluation leakage between duplicate recordings and artists.

Run ablation tests to determine which components improve results.

Do not invent benchmark results.

## 21. PRIVACY, RELIABILITY AND DATA SAFETY

Preserve existing user data through database migrations.

Create backups and rollback procedures before changing persistent storage.

Keep uploaded recordings local unless the user explicitly enables an authorized processing method.

Store API credentials securely outside public frontend source code.

Implement:

- Input validation
- Request cancellation
- Provider timeouts
- Rate-limit handling
- Retry backoff
- Cache invalidation
- Database migration tests
- Duplicate prevention
- Error recovery
- Privacy controls
- Data deletion
- Explicit consent for optional cloud processing

Ensure external service failures do not crash the entire application.

## 22. IMPLEMENTATION ORDER

Complete the project in the following order.

PHASE 1
Audit the repository, inspect the live site, preserve existing functionality and establish the original performance baseline.

PHASE 2
Refactor the recommendation system into modular components with clearly defined interfaces.

PHASE 3
Improve recording identification, audio preprocessing, section-level analysis and preview selection.

PHASE 4
Build the persistent vector index and authorized catalog ingestion pipeline.

PHASE 5
Implement multidimensional acoustic analysis and detailed reranking.

PHASE 6
Implement the weighted music knowledge graph and evaluate its incremental benefit.

PHASE 7
Integrate personalized Taste DNA learning and contextual preferences.

PHASE 8
Upgrade discovery modes, playlist intelligence and explanation generation.

PHASE 9
Improve frontend performance, mobile reliability and user experience.

PHASE 10
Run comprehensive benchmarks, compare against the original application, repair regressions and optimize.

PHASE 11
Prepare a working deployment preview and a production migration plan.

After each phase:

- Run relevant tests
- Record actual results
- Fix discovered failures
- Update documentation
- Preserve a working application
- Continue to the next phase without waiting for routine approval

## 23. FINAL DELIVERABLES

Provide:

1. A complete upgraded working application.
2. All implemented source code.
3. A development branch containing the changes.
4. A working preview where available.
5. A complete architecture diagram.
6. Database and knowledge graph schemas.
7. Audio model comparison results.
8. Original versus upgraded recommendation benchmarks.
9. A feature-preservation report.
10. Automated tests.
11. Deployment instructions.
12. A monthly operating-cost estimate.
13. A catalog expansion strategy.
14. A list of remaining limitations.
15. Documentation explaining how to maintain and improve the system.
16. A clear distinction between completed features, experimental features and features blocked by external dependencies.

## 24. OPERATING INSTRUCTIONS

Work autonomously and thoroughly.

Use GitHub, browser-based computer control, terminal access, official documentation and legitimate development tools wherever appropriate.

Research uncertain technical decisions before implementing them.

Do not repeatedly ask me to perform routine development tasks you can complete yourself.

Only request my involvement when credentials, purchases, deployment authorization or essential decisions genuinely require it.

Do not substitute mock data, hardcoded recommendations, random similarity percentages or cosmetic demonstrations for functioning recommendation technology.

Do not claim functionality has been implemented unless it actually works.

Do not sacrifice recommendation quality just to produce a visually impressive website.

Prioritize the following objectives in order:

1. Genuine acoustic recommendation accuracy
2. Discovery of unfamiliar and underground music
3. Recommendation relevance
4. Preservation of existing functionality
5. Speed and efficiency
6. Reliability
7. Low operating cost
8. User experience
9. Scalability

The ultimate goal is to make Crate capable of discovering music that captures exactly what a listener enjoys about a song, including musical characteristics the listener may not know how to describe.

Begin by inspecting the actual repository and live application.

Then implement the highest-impact improvements and continue through the complete development process.
