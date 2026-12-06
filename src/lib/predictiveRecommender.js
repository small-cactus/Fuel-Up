/**
 * Predictive fueling uses the recent GPS window, observed fueling history, station
 * prices and estimated range to recommend a stop along the projected route.
 * `recommend` scores one window. `createPredictiveRecommender` tracks offers,
 * cooldowns and presentation timing across location updates.
 */
const { DEFAULT_OPTIONS } = require('./predictiveRecommender/options.js');
const {
  computeRoadComplexity,
  inferTrafficPause,
  buildPresentationPlan,
  isPeakTrafficTime,
  computeSmoothedHeading,
  projectStation,
  findCorridorCandidates,
} = require('./predictiveRecommender/tripContext.js');
const { computeAccessPenaltyPrice, scoreDestinationLikelihood } = require('./predictiveRecommender/stationScoring.js');
const { recommend } = require('./predictiveRecommender/recommend.js');
const { createPredictiveRecommender } = require('./predictiveRecommender/session.js');

module.exports = {
  createPredictiveRecommender,
  recommend,
  buildPresentationPlan,
  findCorridorCandidates,
  scoreDestinationLikelihood,
  computeAccessPenaltyPrice,
  isPeakTrafficTime,
  computeSmoothedHeading,
  projectStation,
  inferTrafficPause,
  computeRoadComplexity,
  DEFAULT_OPTIONS,
};
